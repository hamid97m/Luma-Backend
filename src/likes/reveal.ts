import { sql } from '../db.js'
import { notifyUserLike, notifyUserLikesDigest } from '../notify/userNotify.js'
import { getLikesAccess } from './unlock.js'
import { isEligibleRevealLiker, pickRevealCandidates, tehranDate, type RevealCandidate } from './revealPick.js'

/** How many likers a woman has open at once, and how many new ones a day. */
export const REVEALS_PER_DAY = 3

/** `swiperIds`: every liker she can see now. `swiperId`: the first of them. */
export type RevealResult = { applies: false } | { applies: true; swiperId: string | null; swiperIds: string[] }

type Viewer = {
  id: string
  gender: string
  is_seed: boolean | null
  geo_city: string | null
  telegram_id: number | null
  allows_write_to_pm: boolean | null
  locale: string | null
}

/** One of her reveals that still matters: shown today, or not answered yet. */
type RevealRow = {
  swiper_id: string
  revealed_on: string
  notified_at: string | null
  /** She has swiped this liker (either direction). */
  acted: boolean
  /**
   * He is still a live incoming liker. Seed / no-photo do NOT count as gone (an
   * already-shown reveal can stay). Gone = deleted, banned, paused, blocked
   * either way, or matched (any route).
   */
  live: boolean
}

// A query error must fail the whole reveal: reading it as "no row" would either
// show her every like (viewer) or send a second like DM (reveal). postgres.js
// throws on every read error, so nothing below swallows one.
async function loadViewer(userId: string): Promise<Viewer | null> {
  const [row] = await sql<Viewer[]>`
    select id, gender, is_seed, geo_city, telegram_id, allows_write_to_pm, locale
    from users where id = ${userId}`
  return row ?? null
}

/** Today's reveals plus every earlier one she has not answered. */
async function loadReveals(userId: string, today: string): Promise<RevealRow[]> {
  return sql<RevealRow[]>`
    select r.swiper_id, r.revealed_on::text as revealed_on, r.notified_at, x.acted,
           (
             exists (
               select 1 from users l
               where l.id = r.swiper_id
                 and l.deleted_at is null and l.banned_at is null and l.paused_at is null
                 and (l.suspended_until is null or l.suspended_until <= now()))
             and not exists (
               select 1 from blocks b
               where (b.blocker_id = r.user_id and b.blocked_id = r.swiper_id)
                  or (b.blocker_id = r.swiper_id and b.blocked_id = r.user_id))
             and not exists (
               select 1 from matches m
               where (m.user1_id = r.user_id and m.user2_id = r.swiper_id)
                  or (m.user1_id = r.swiper_id and m.user2_id = r.user_id))
           ) as live
    from like_reveals r
    cross join lateral (
      select exists (
        select 1 from swipes s where s.swiper_id = r.user_id and s.swiped_id = r.swiper_id
      ) as acted
    ) x
    where r.user_id = ${userId}
      and (r.revealed_on = ${today}::date or not x.acted)
    order by r.revealed_on asc, r.swiper_id asc`
}

/** Every like-swipe aimed at her, uncapped. */
async function loadLikeSwipes(userId: string): Promise<Array<{ swiper_id: string; created_at: string }>> {
  return sql<Array<{ swiper_id: string; created_at: string }>>`
    select swiper_id, created_at from swipes
    where swiped_id = ${userId} and direction = 'like'
    order by swiper_id asc`
}

type CandidateRow = {
  id: string
  liked_at: string
  name: string | null
  geo_city: string | null
  last_active: string | null
  is_seed: boolean | null
  paused_at: string | null
  deleted_at: string | null
  banned_at: string | null
  photo_count: number
}

/** Incoming likers she has not swiped, not blocked either way and not matched,
 *  filtered to reveal-eligible ones. Also returns their names (for the DM). */
async function loadCandidates(userId: string): Promise<{ candidates: RevealCandidate[]; names: Map<string, string> }> {
  // One statement (was: paged likes, paged her swipes, blocks, matches, then
  // users + photos in chunks of 50).
  const rows = await sql<CandidateRow[]>`
    select s.swiper_id as id, s.created_at as liked_at,
           u.name, u.geo_city, u.last_active, u.is_seed, u.paused_at, u.deleted_at, u.banned_at,
           (select count(*) from user_photos p where p.user_id = u.id)::int as photo_count
    from swipes s
    join users u on u.id = s.swiper_id
    where s.swiped_id = ${userId}
      and s.direction = 'like'
      and (u.suspended_until is null or u.suspended_until <= now())
      and not exists (
        select 1 from swipes mine where mine.swiper_id = ${userId} and mine.swiped_id = s.swiper_id)
      and not exists (
        select 1 from blocks b
        where (b.blocker_id = ${userId} and b.blocked_id = s.swiper_id)
           or (b.blocker_id = s.swiper_id and b.blocked_id = ${userId}))
      and not exists (
        select 1 from matches m
        where (m.user1_id = ${userId} and m.user2_id = s.swiper_id)
           or (m.user1_id = s.swiper_id and m.user2_id = ${userId}))
    order by s.swiper_id asc`

  const candidates: RevealCandidate[] = []
  const names = new Map<string, string>()
  for (const u of rows) {
    if (!isEligibleRevealLiker({
      isSeed: Boolean(u.is_seed),
      pausedAt: u.paused_at ?? null,
      deletedAt: u.deleted_at ?? null,
      bannedAt: u.banned_at ?? null,
      photoCount: u.photo_count,
    })) continue
    names.set(u.id, u.name ?? '')
    candidates.push({
      id: u.id,
      geoCity: u.geo_city ?? null,
      lastActive: u.last_active ?? u.liked_at ?? '',
      likedAt: u.liked_at ?? '',
    })
  }
  return { candidates, names }
}

/**
 * Her open likers: up to REVEALS_PER_DAY at once. A reveal stays until she
 * answers it (or he is gone); each Tehran day at most REVEALS_PER_DAY new ones
 * are added, best first (same city, then most recently active).
 *
 * New reveals are announced once a day: one name as a like notice, several as
 * one digest ("A, B and C liked you").
 *
 * `waitForNotify: false` sends that notice in the background so a user-facing
 * read isn't held up by Telegram. The reveal job keeps the default (await) so
 * its per-woman loop stays sequential and under the bot's send rate limit.
 */
export async function ensureDailyReveal(
  userId: string,
  now = new Date(),
  { waitForNotify = true }: { waitForNotify?: boolean } = {},
): Promise<RevealResult> {
  const viewer = await loadViewer(userId)
  if (!viewer || viewer.gender !== 'woman' || viewer.is_seed) return { applies: false }

  const today = tehranDate(now)
  const result = (ids: string[]): RevealResult => ({ applies: true, swiperId: ids[0] ?? null, swiperIds: ids })
  const openIds = (rows: RevealRow[]) => rows.filter((r) => !r.acted && r.live).map((r) => r.swiper_id)

  const reveals = await loadReveals(userId, today)
  const open = openIds(reveals)
  const shownToday = reveals.filter((r) => r.revealed_on === today).length
  const room = Math.min(REVEALS_PER_DAY - open.length, REVEALS_PER_DAY - shownToday)
  if (room <= 0) return result(open)

  const known = new Set(reveals.map((r) => r.swiper_id))
  const { candidates, names } = await loadCandidates(userId)
  const picked = pickRevealCandidates({ geoCity: viewer.geo_city }, candidates.filter((c) => !known.has(c.id)), room)
  if (picked.length === 0) return result(open)

  // The day's budget is re-checked under a lock, so two requests arriving
  // together cannot reveal more than REVEALS_PER_DAY people in one day.
  const inserted = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${userId}), 7301)`
    const [{ n }] = await tx<{ n: number }[]>`
      select count(*)::int as n from like_reveals where user_id = ${userId} and revealed_on = ${today}`
    const take = picked.slice(0, Math.max(0, REVEALS_PER_DAY - n))
    if (take.length === 0) return [] as { swiper_id: string }[]
    return tx<{ swiper_id: string }[]>`
      insert into like_reveals ${tx(take.map((p) => ({ user_id: userId, swiper_id: p.id, revealed_on: today })))}
      on conflict do nothing
      returning swiper_id`
  }) as { swiper_id: string }[]

  // Read back what is there now (another request may have revealed for her
  // meanwhile), so every caller sees the same people in the same order.
  const shown = openIds(await loadReveals(userId, today))
  if (inserted.length === 0) return result(shown)
  const newIds = inserted.map((r) => r.swiper_id)

  // One notice a day. Push first, else a bot DM when Telegram allows it;
  // notified_at is stamped only when one of them actually went out.
  const alreadyToldToday = reveals.some((r) => r.revealed_on === today && r.notified_at)
  const notify = (async () => {
    if (alreadyToldToday) return
    try {
      const newNames = newIds.map((id) => names.get(id) ?? '').filter(Boolean)
      const sent = newNames.length > 1
        ? await notifyUserLikesDigest(viewer, newNames)
        : await notifyUserLike(viewer, names.get(newIds[0]) ?? '', 'like_reveal')
      if (sent === 'none') return
      await sql`
        update like_reveals set notified_at = ${new Date().toISOString()}
        where user_id = ${userId} and revealed_on = ${today} and swiper_id = any(${newIds}::uuid[])`
    } catch (err) {
      console.error(err)
    }
  })()
  if (waitForNotify) await notify
  return result(shown)
}

export async function hiddenIncomingLikerIds(userId: string, now = new Date()): Promise<string[]> {
  // Invite unlock / premium: nobody is hidden from her.
  if ((await getLikesAccess(userId, now.getTime())).unlocked) return []
  const reveal = await ensureDailyReveal(userId, now, { waitForNotify: false })
  if (!reveal.applies) return []
  const shown = new Set(reveal.swiperIds)
  const likes = await loadLikeSwipes(userId)
  return likes.map((l) => l.swiper_id).filter((id) => !shown.has(id))
}
