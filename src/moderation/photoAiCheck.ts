import type { FastifyBaseLogger } from 'fastify'
import { sql } from '../db.js'
import * as storage from '../storage.js'
import { grantAfterPhotoCheck } from '../likes/unlock.js'
import { pauseForPhotoReview } from './autoPause.js'
import { removeExtraPhoto } from '../photos/removeExtraPhoto.js'
import { notifyUserPhotoRemoved } from '../notify/userNotify.js'
import type { Locale } from '../i18n/locale.js'

export type PhotoVerdict = { approved: boolean; reason: string | null }
export const APPARENT_GENDERS = ['man', 'woman', 'unclear'] as const
export type ApparentGender = (typeof APPARENT_GENDERS)[number]
export type PhotoReview = PhotoVerdict & {
  apparentGender: ApparentGender | null
  promptTokens: number | null
  completionTokens: number | null
}

// Private copies of rejected photos (the pause deletes the originals).
export const EVIDENCE_BUCKET = 'photo-ai-evidence' as const

const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions'
const DEEPSEEK_MODEL = 'deepseek-flash'
const TIMEOUT_MS = 30_000
// Hard spend ceiling per process per UTC day (~$0.0003 per call). Over the cap
// the check is skipped uncached; the user's next photo change retries it.
const DEFAULT_DAILY_LIMIT = 1000

export const REJECT_REASONS = [
  'not_real_person', 'multiple_people', 'celebrity_or_stock', 'nudity', 'contact_or_ad',
] as const

// Only one photo has to show the member: the other photos just must not be
// harmful. These reasons remove an extra photo, and pause the account when the
// main photo breaks them. The remaining reasons ("not the member") matter only
// while no photo on the profile shows the member. Every rejection stays cached.
const HARMFUL_REASONS: readonly string[] = ['nudity', 'contact_or_ad']

// Per user per UTC day, so one account churning its photos can't spend
// everyone's daily budget. A full profile is 6 photos.
const USER_DAILY_LIMIT = 20

let usage = { day: '', calls: 0, perUser: new Map<string, number>() }

function takeDailySlot(userId: string): boolean {
  const limit = Number(process.env.PHOTO_CHECK_DAILY_LIMIT) || DEFAULT_DAILY_LIMIT
  const day = new Date().toISOString().slice(0, 10)
  if (usage.day !== day) usage = { day, calls: 0, perUser: new Map() }
  const userCalls = usage.perUser.get(userId) ?? 0
  if (usage.calls >= limit || userCalls >= USER_DAILY_LIMIT) return false
  usage.calls++
  usage.perUser.set(userId, userCalls + 1)
  return true
}

// Photo ids with a DeepSeek call in flight; repeat triggers wait on it.
const inFlight = new Map<string, Promise<PhotoVerdict>>()

const SYSTEM_PROMPT = `You review a profile photo of a user on a dating app. Other users see these photos, so they must show the real user.
Reply with a JSON object only, exactly: {"approved": boolean, "reason": string | null, "apparent_gender": "man" | "woman" | "unclear"}
Reject (approved false) only when the photo clearly breaks one of these rules, with reason set to the rule's code:
- "not_real_person": not a real photo of a person — cartoon, drawing, anime, AI-generated art, logo, meme, landscape, object, animal or a screenshot.
- "multiple_people": two or more faces are clearly shown with similar size and prominence — a group, couple or friends photo — so it is not possible to tell which person is the user. Count faces, not bodies: other people are fine when it is still obvious who the main person is — people whose face is hidden, turned away, cropped out or blurred, bodies, arms or hands of others, a child or a clearly smaller, off-centre or background person next to one dominant face, passers-by, a poster or a mirror reflection of the same person.
- "celebrity_or_stock": not the user's own photo — a recognizable celebrity, actor, singer, athlete, influencer or other public figure, or an image taken from the internet: a professional stock, model, fashion, magazine or advertising shot, a studio photoshoot with professional lighting and retouching, a movie or TV still, a wallpaper or Pinterest-style aesthetic picture, or any photo carrying a watermark, stock-site logo, photographer credit or another account's username.
- "nudity": nudity or sexual content. Swimwear at a beach or pool and gym clothes are fine; exposed genitals or nipples, underwear-only shots or sexual poses are not.
- "contact_or_ad": a visible phone number, social-media handle or ID, URL, QR code, or advertising text.
Sunglasses, hats, filters, selfies and casual or low-quality photos are fine: an ordinary phone selfie or snapshot of a non-famous person is the user's own photo. A real photo in which a real person is clearly the subject is also fine when the face is partly or fully hidden — face covered, turned away or cut off, taken from behind or from far away, or too dark or blurry: never reject such a photo for a missing or hidden face. A photo with no person in it (a tree, a landscape, an object) is still "not_real_person". If you are unsure, approve.
When approved, reason is null.
"apparent_gender" is your best guess of the gender of the main person in the photo; it is only a note for human moderators and must never change "approved" or "reason". Use "unclear" when you are not confident, the face is not visible, it is not clear which person is the main one, the person looks like a child, or there is no person.`

/**
 * Validates the model's JSON reply. Throws on non-JSON or a missing verdict
 * (a transient model failure, so nothing is cached and nobody is paused). A
 * rejection pauses the user and deletes every photo, so one that names none of
 * our rules counts as approved.
 */
export function parsePhotoVerdict(content: string): PhotoVerdict {
  const parsed = JSON.parse(content) as Record<string, unknown> | null
  if (!parsed || typeof parsed !== 'object' || typeof parsed.approved !== 'boolean') {
    throw new Error('photo_check_bad_reply')
  }
  if (parsed.approved || !(REJECT_REASONS as readonly unknown[]).includes(parsed.reason)) {
    return { approved: true, reason: null }
  }
  return { approved: false, reason: parsed.reason as string }
}

/** The photo's apparent gender from the model's reply; anything unexpected → null. Never throws. */
export function parseApparentGender(content: string): ApparentGender | null {
  try {
    const v = (JSON.parse(content) as Record<string, unknown> | null)?.apparent_gender
    return (APPARENT_GENDERS as readonly unknown[]).includes(v) ? (v as ApparentGender) : null
  } catch {
    return null
  }
}

/** One DeepSeek vision call. Throws on network/API/parse failure. */
export async function askDeepSeekPhoto(userId: string, imageUrl: string): Promise<PhotoReview> {
  const apiKey = process.env.DEEPSEEK_API_KEY
  if (!apiKey) throw new Error('DEEPSEEK_API_KEY is not set')
  if (!takeDailySlot(userId)) throw new Error('photo_check_daily_limit')

  const res = await fetch(DEEPSEEK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: DEEPSEEK_MODEL,
      // Thinking is on by default and bills hundreds of hidden output tokens.
      thinking: { type: 'disabled' },
      temperature: 0,
      max_tokens: 60,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        // Images are only accepted in user messages. "low" downscales to
        // 512×512, which caps the image at a fraction of the full-size tokens.
        { role: 'user', content: [{ type: 'image_url', image_url: { url: imageUrl, detail: 'low' } }] },
      ],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`deepseek_http_${res.status}`)

  const body = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }
  const content = body.choices?.[0]?.message?.content
  if (!content) throw new Error('deepseek_empty_reply')
  return {
    ...parsePhotoVerdict(content),
    apparentGender: parseApparentGender(content),
    promptTokens: body.usage?.prompt_tokens ?? null,
    completionTokens: body.usage?.completion_tokens ?? null,
  }
}

/** Copies a photo into the private evidence bucket. Never throws; null on failure. */
async function saveEvidence(userId: string, photoId: string): Promise<string | null> {
  const path = `${userId}/${photoId}`
  let data: Buffer | null
  try {
    data = await storage.download('profile-photos', path)
  } catch (err) {
    console.error('[moderation] evidence download failed:', (err as Error).message)
    return null
  }
  if (!data) {
    console.error('[moderation] evidence download failed:', 'empty')
    return null
  }
  try {
    await storage.upload(EVIDENCE_BUCKET, path, data)
  } catch (err) {
    console.error('[moderation] evidence upload failed:', (err as Error).message)
    return null
  }
  return path
}

type CheckablePhoto = { id: string; url: string }

async function mainPhoto(userId: string): Promise<{ id: string; url: string } | null> {
  // A failed read counts as "no main photo", as before.
  const [data] = await sql<{ id: string; url: string }[]>`
    select id, url from user_photos where user_id = ${userId}
    order by position asc limit 1`.catch(() => [])
  return data ?? null
}

async function isCheckableUser(userId: string): Promise<boolean> {
  let user
  try {
    ;[user] = await sql`
      select age, is_seed, paused_at, banned_at, deleted_at from users where id = ${userId}`
  } catch (error) {
    throw new Error(`photo_check_user_failed: ${(error as Error).message}`)
  }
  // New accounts are created with age 0; the real profile only lands with the
  // onboarding profile save, so age 0 means sign-up is unfinished.
  return Boolean(user && user.age > 0 && !user.is_seed && !user.paused_at && !user.banned_at && !user.deleted_at)
}

async function review(userId: string, photo: { id: string; url: string }): Promise<PhotoVerdict> {
  const { promptTokens, completionTokens, apparentGender, ...verdict } = await askDeepSeekPhoto(userId, photo.url)
  const evidencePath = verdict.approved ? null : await saveEvidence(userId, photo.id)
  try {
    await sql`
      insert into photo_ai_checks ${sql({
        photo_id: photo.id,
        user_id: userId,
        approved: verdict.approved,
        reason: verdict.reason,
        photo_url: photo.url,
        evidence_path: evidencePath,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        apparent_gender: apparentGender,
      })}
      on conflict (photo_id) do nothing`
  } catch (error) {
    console.error('[moderation] photo_ai_checks upsert failed:', (error as Error).message)
  }
  return verdict
}

function reviewOnce(userId: string, photo: { id: string; url: string }): Promise<PhotoVerdict> {
  let pending = inFlight.get(photo.id)
  if (!pending) {
    pending = review(userId, photo).finally(() => inFlight.delete(photo.id))
    inFlight.set(photo.id, pending)
  }
  return pending
}

/**
 * True when one of the user's non-main photos passes the review, so the profile
 * still shows the member. Reviews extras not reviewed yet, in order, and stops
 * at the first approved one. Throws when a lookup or a review fails.
 */
async function hasApprovedExtra(userId: string): Promise<boolean> {
  let photos: CheckablePhoto[]
  let cached: Map<string, boolean>
  try {
    photos = await sql<CheckablePhoto[]>`
      select id, url from user_photos where user_id = ${userId} and position > 0 order by position asc`
    const rows = photos.length
      ? await sql<{ photo_id: string; approved: boolean }[]>`
          select photo_id, approved from photo_ai_checks where photo_id in ${sql(photos.map((p) => p.id))}`
      : []
    cached = new Map(rows.map((r) => [r.photo_id, r.approved]))
  } catch (error) {
    throw new Error(`photo_check_lookup_failed: ${(error as Error).message}`)
  }
  if (photos.some((p) => cached.get(p.id) === true)) return true
  for (const photo of photos) {
    if (cached.has(photo.id)) continue
    if ((await reviewOnce(userId, photo)).approved) return true
  }
  return false
}

/**
 * AI-reviews a user's main (position 0) photo once per photo. A harmful main
 * photo (nudity, contact or ad) pauses them for photo review; one that only
 * fails to show the member pauses them when no other photo shows the member
 * either. Seed, paused, banned, deleted and unfinished accounts, and approved
 * photos, are skipped. Returns the verdict, or null when nothing was checked.
 */
export async function checkMainPhoto(userId: string): Promise<PhotoVerdict | null> {
  if (!(await isCheckableUser(userId))) return null

  const photo = await mainPhoto(userId)
  if (!photo) return null

  let done: { approved: boolean; reason: string | null } | undefined
  try {
    ;[done] = await sql<{ approved: boolean; reason: string | null }[]>`
      select approved, reason from photo_ai_checks where photo_id = ${photo.id}`
  } catch (error) {
    throw new Error(`photo_check_lookup_failed: ${(error as Error).message}`)
  }
  if (done?.approved) return null

  // A cached rejection still pauses: an earlier pause can have been skipped
  // because the photo briefly stopped being main.
  const verdict: PhotoVerdict = done ? { approved: false, reason: done.reason } : await reviewOnce(userId, photo)

  // The call takes seconds; if they swapped their main photo or the account
  // changed state meanwhile, this verdict must not pause them.
  if (verdict.approved) return verdict
  const harmful = HARMFUL_REASONS.includes(verdict.reason ?? '')
  if (!harmful && (await hasApprovedExtra(userId))) return verdict
  if ((await mainPhoto(userId))?.id === photo.id && (await isCheckableUser(userId))) {
    await pauseForPhotoReview(userId)
  }
  return verdict
}

/**
 * AI-reviews every non-main photo not reviewed yet (cached per photo) and
 * removes the harmful ones (nudity, contact or ad), then tells the user once.
 * Extra photos need not show the member. Returns how many photos were removed. A failed review stops
 * the pass (photos removed so far still count and are notified) and rethrows.
 */
export async function checkExtraPhotos(userId: string): Promise<number> {
  if (!(await isCheckableUser(userId))) return 0

  let photos: CheckablePhoto[]
  let cached: Map<string, PhotoVerdict>
  try {
    photos = await sql<CheckablePhoto[]>`
      select id, url from user_photos where user_id = ${userId} and position > 0 order by position asc`
    const rows = photos.length
      ? await sql<{ photo_id: string; approved: boolean; reason: string | null }[]>`
          select photo_id, approved, reason from photo_ai_checks where photo_id in ${sql(photos.map((p) => p.id))}`
      : []
    cached = new Map(rows.map((r) => [r.photo_id, { approved: r.approved, reason: r.reason }]))
  } catch (error) {
    throw new Error(`photo_check_lookup_failed: ${(error as Error).message}`)
  }

  let removed = 0
  let failure: unknown = null
  for (const photo of photos) {
    let verdict = cached.get(photo.id)
    if (!verdict) {
      try {
        verdict = await reviewOnce(userId, photo)
      } catch (err) {
        failure = err
        break
      }
    }
    if (verdict.approved || !verdict.reason || !HARMFUL_REASONS.includes(verdict.reason)) continue
    // The review takes seconds: the account may have been paused/deleted meanwhile.
    if (!(await isCheckableUser(userId))) break
    if (await removeExtraPhoto(userId, photo.id)) removed++
  }

  if (removed > 0) await notifyPhotoRemoved(userId)
  if (failure) throw failure
  return removed
}

async function notifyPhotoRemoved(userId: string): Promise<void> {
  try {
    const [u] = await sql<{ id: string; telegram_id: number | null; allows_write_to_pm: boolean | null; locale: Locale | null }[]>`
      select id, telegram_id, allows_write_to_pm, locale from users where id = ${userId}`
    if (u) await notifyUserPhotoRemoved(u)
  } catch (err) {
    console.error('[moderation] notifyPhotoRemoved failed:', (err as Error)?.message ?? err)
  }
}

/**
 * Checks the main photo first, then every other photo. When the main photo
 * paused the account every photo is already deleted, so the extras are skipped.
 */
export async function checkAllPhotos(userId: string): Promise<{ main: PhotoVerdict | null; removed: number }> {
  const main = await checkMainPhoto(userId)
  return { main, removed: await checkExtraPhotos(userId) }
}

/**
 * Fire-and-forget: a photo or profile save must never wait on, or fail
 * because of, DeepSeek. No-op without DEEPSEEK_API_KEY or with PHOTO_AI_CHECK=off.
 */
export function schedulePhotoCheck(userId: string, log: FastifyBaseLogger): void {
  if (!process.env.DEEPSEEK_API_KEY || process.env.PHOTO_AI_CHECK === 'off') return
  checkAllPhotos(userId)
    .then(({ main, removed }) => {
      if (main && !main.approved) log.info({ userId, reason: main.reason }, 'main photo rejected by AI check')
      if (removed) log.info({ userId, removed }, 'extra photos removed by AI check')
    })
    .catch((err) => log.warn({ err, userId }, 'photo AI check failed'))
}
