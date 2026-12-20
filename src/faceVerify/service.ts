import { randomUUID } from 'node:crypto'
import type { FastifyBaseLogger } from 'fastify'
import sharp from 'sharp'
import { sql } from '../db.js'
import * as storage from '../storage.js'
import { trackMessageWork } from '../messaging/inflight.js'
import { notifyUserFacePhotoMismatch } from '../notify/userNotify.js'
import { pauseForPhotoReview } from '../moderation/autoPause.js'
import { isFaceVerifySignupOn } from './config.js'
import { faceVerifiedSql, faceInReviewSql } from './badge.js'
import { analyzeFaces, faceEngineAvailable } from './engine.js'
import {
  cosineSim, decide, largestFace, matchOutcome, posesFor, selfConsistencyOf, thresholdsFromEnv, validateSelfies,
  yawLimitsFromEnv, POSES,
  type Pose, type Selfies, type FaceCheckCode,
} from './decide.js'

/**
 * Face verification orchestration.
 *
 * Three entry points share one endpoint (POST /face-verification):
 *  - admin-required (`face_verification_required_at` set): selfies compared with
 *    the current profile photos right away → passed / review / rejected (a
 *    clear mismatch; the user retries); blocks until done.
 *  - signup step (moderation_config.face_verify_signup, user not setupComplete):
 *    taken BEFORE any profile photo exists, so the front selfie's embedding is
 *    kept as the reference (status pending_photos) and compared once photos are
 *    confirmed (scheduleFaceEvaluation). Never blocks signup. An unclear
 *    result lands in the admin queue; a clear mismatch is rejected on the spot,
 *    exactly as an admin's reject would (the user becomes required).
 *  - voluntary (source 'self'): a finished user who isn't verified (see
 *    badge.ts) takes the check to get the "verified" badge. Same comparison as
 *    the admin-required flow (passed / review / clear mismatch → own photo
 *    required), but it never blocks: no requirement is set, a review just
 *    waits in the admin queue (an admin's reject then starts the requirement).
 *
 * The admin-required check takes three selfies (front / left / right); signup
 * and the voluntary check take one front selfie (posesFor) — side shots an
 * older app still sends for those are ignored.
 *
 * Selfies are re-encoded in memory and, for a stored attempt, written to the
 * private 'face-verification' bucket; the daily cleanup deletes them (and the
 * reference embedding) after FACE_SELFIE_RETENTION_DAYS. Image data is never
 * logged. A 422 (bad shot) stores nothing.
 */

export const FACE_BUCKET = 'face-verification' as const
export const MAX_SELFIE_BYTES = 1.5 * 1024 * 1024
const MAX_SIDE_PX = 1080

export type VerificationState = 'none' | 'review' | 'rejected'

export interface VerificationStatus {
  required: boolean
  state: VerificationState
  verifiedAt: string | null
  /** Shows the "verified" badge (badge.ts): verified and a photo from then is still up. */
  verified: boolean
  /** Onboarding should show the selfie step (setting on, signup not finished,
   *  no passed / approved / pending / review attempt yet). */
  signupStep: boolean
  /** Paused because the latest check found the profile photos are someone
   *  else: the paused screen says "this photo is not you" (the selfie is kept
   *  and compared with the new photo). False again once a photo is uploaded. */
  photoMismatch: boolean
}

interface Context {
  requiredAt: Date | null
  verifiedAt: Date | null
  /** The badge rule (badge.ts). */
  verified: boolean
  /** An undecided attempt of any source is waiting for an admin. */
  inReview: boolean
  setupComplete: boolean
  /** Latest attempt status within the current requirement (see below). */
  requiredLatest: string | null
  /** Any attempt that makes the signup step done: passed/approved/pending_photos/review. */
  signupDone: boolean
  /** A signup selfie is captured and waiting for photos (re-submits allowed). */
  signupPending: boolean
  signupSetting: boolean
  photoMismatch: boolean
}

async function loadContext(userId: string): Promise<Context | null> {
  // An attempt belongs to the current requirement when it was made — or
  // decided (a rejected signup attempt is what starts the requirement) — at or
  // after required_at.
  const [row] = await sql<{
    required_at: Date | null; verified_at: Date | null; age: number
    required_latest: string | null; signup_done: boolean; signup_pending: boolean
    photo_mismatch: boolean | null; verified: boolean; in_review: boolean
  }[]>`
    select u.face_verification_required_at as required_at, u.face_verified_at as verified_at, u.age,
           ${faceVerifiedSql('u')} as verified, ${faceInReviewSql('u')} as in_review,
           (select f.status from face_verifications f
             where f.user_id = u.id
               and (f.created_at >= u.face_verification_required_at or f.decided_at >= u.face_verification_required_at)
             order by f.created_at desc limit 1) as required_latest,
           exists (select 1 from face_verifications f
             where f.user_id = u.id and f.status in ('passed', 'approved', 'pending_photos', 'review')) as signup_done,
           exists (select 1 from face_verifications f
             where f.user_id = u.id and f.source = 'signup' and f.status = 'pending_photos') as signup_pending,
           u.paused_at is not null and (select f.status = 'pending_photos' and f.error = 'profile_mismatch'
             from face_verifications f where f.user_id = u.id order by f.created_at desc limit 1) as photo_mismatch
    from users u where u.id = ${userId}`
  if (!row) return null
  return {
    requiredAt: row.required_at,
    verifiedAt: row.verified_at,
    verified: row.verified === true,
    inReview: row.in_review === true,
    setupComplete: row.age > 0,
    requiredLatest: row.required_latest,
    signupDone: row.signup_done,
    signupPending: row.signup_pending,
    photoMismatch: row.photo_mismatch === true,
    signupSetting: await isFaceVerifySignupOn(),
  }
}

const signupAllowed = (c: Context) =>
  c.signupSetting && !c.setupComplete && c.verifiedAt == null && c.requiredAt == null

/** Status for the user screen. Null when the user doesn't exist. */
export async function getVerificationStatus(userId: string): Promise<VerificationStatus | null> {
  const c = await loadContext(userId)
  if (!c) return null
  const required = c.requiredAt != null
  const state: VerificationState = !required ? 'none'
    // pending_photos here: the selfie is waiting for the comparison with a new
    // profile photo (runs right after the upload) — nothing for the user to do.
    : c.requiredLatest === 'review' || c.requiredLatest === 'pending_photos' ? 'review'
    : c.requiredLatest === 'rejected' ? 'rejected'
    : 'none'
  return {
    required,
    state,
    verifiedAt: c.verifiedAt ? new Date(c.verifiedAt).toISOString() : null,
    verified: c.verified,
    signupStep: signupAllowed(c) && !c.signupDone,
    photoMismatch: c.photoMismatch,
  }
}

export type SubmitResult =
  | { httpStatus: 200; body: { status: 'passed' | 'review' | 'captured' | 'photo_required' } }
  | { httpStatus: 400; body: { error: 'invalid_image'; pose: Pose } }
  | { httpStatus: 413; body: { error: 'image_too_large'; pose: Pose } }
  | { httpStatus: 409; body: { error: 'not_required' | 'already_in_review' } }
  | { httpStatus: 422; body: { error: 'face_check_failed'; code: FaceCheckCode; pose?: Pose } }
  | { httpStatus: 404; body: { error: 'user_not_found' } }

/** base64 (with or without a `data:…;base64,` prefix) → bytes, or null. */
export function decodeBase64Image(v: unknown): Buffer | null {
  if (typeof v !== 'string' || !v) return null
  const prefix = /^data:[^,]*;base64,/i.exec(v)
  const b64 = (prefix ? v.slice(prefix[0].length) : v).replace(/\s+/g, '')
  if (!b64 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(b64)) return null
  const buf = Buffer.from(b64, 'base64')
  return buf.length ? buf : null
}

const ACCEPTED_FORMATS = new Set(['jpeg', 'png', 'webp'])

/** EXIF-rotate, shrink to ≤1080 px, JPEG q85 — in memory. Null when the input
 *  isn't a JPEG/PNG/WebP sharp can read. */
async function reencode(input: Buffer): Promise<{ data: Buffer; width: number } | null> {
  try {
    const meta = await sharp(input).metadata()
    if (!meta.format || !ACCEPTED_FORMATS.has(meta.format)) return null
    const { data, info } = await sharp(input)
      .rotate()
      .resize({ width: MAX_SIDE_PX, height: MAX_SIDE_PX, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer({ resolveWithObject: true })
    return { data, width: info.width }
  } catch {
    return null
  }
}

/** Largest-face embedding of each current profile photo that has a face.
 *  Missing/unreadable files are skipped; engine failures throw. */
async function profileEmbeddings(userId: string): Promise<Float32Array[]> {
  const photos = await sql<{ id: string }[]>`
    select id from user_photos where user_id = ${userId} order by position asc`
  const out: Float32Array[] = []
  for (const p of photos) {
    let bytes: Buffer | null = null
    try {
      bytes = await storage.download('profile-photos', `${userId}/${p.id}`)
    } catch {
      bytes = null
    }
    if (!bytes) continue
    const face = largestFace(await analyzeFaces(bytes))
    if (face) out.push(face.embedding)
  }
  return out
}

export type FaceSource = 'admin' | 'signup' | 'self'

interface AttemptFields {
  status: 'passed' | 'review' | 'pending_photos'
  source: FaceSource
  profile_match?: number | null
  self_consistency?: number | null
  yaw_front?: number | null
  yaw_left?: number | null
  yaw_right?: number | null
  error?: string | null
  ref_embedding?: Float32Array | null
}

export const selfiePath = (userId: string, verificationId: string, pose: Pose) =>
  `${userId}/${verificationId}-${pose}.jpg`

/**
 * Store the selfies + the attempt row. A pass also lifts the requirement and
 * marks the user verified. A new attempt replaces any earlier pending_photos
 * attempt of the same source (row + files), so the latest is the one
 * evaluated. Selfie write failures are logged and the attempt is kept without
 * them (paths null); a failed row insert removes the new files.
 */
async function recordAttempt(
  userId: string,
  images: Partial<Record<Pose, { data: Buffer }>>,
  fields: AttemptFields,
): Promise<void> {
  const id = randomUUID()
  const paths: Partial<Record<Pose, string>> = {}
  for (const pose of POSES) {
    const image = images[pose]
    if (!image) continue
    const path = selfiePath(userId, id, pose)
    try {
      await storage.upload(FACE_BUCKET, path, image.data)
      paths[pose] = path
    } catch (err) {
      console.error('[faceVerify] selfie store failed:', (err as Error)?.message ?? err)
    }
  }
  const { ref_embedding, ...rest } = fields
  let replaced: { front_path: string | null; left_path: string | null; right_path: string | null }[] = []
  try {
    await sql.begin(async (tx) => {
      replaced = await tx`
        delete from face_verifications
        where user_id = ${userId} and source = ${fields.source} and status = 'pending_photos'
        returning front_path, left_path, right_path`
      await tx`insert into face_verifications ${tx({
        id, user_id: userId, ...rest,
        front_path: paths.front ?? null, left_path: paths.left ?? null, right_path: paths.right ?? null,
      })}`
      if (ref_embedding) {
        await tx`
          update face_verifications set ref_embedding = ${Array.from(ref_embedding)}::real[]
          where id = ${id}`
      }
      if (fields.status === 'passed') {
        await tx`
          update users set face_verification_required_at = null, face_verified_at = now()
          where id = ${userId}`
      }
    })
  } catch (err) {
    await storage.remove(FACE_BUCKET, Object.values(paths) as string[]).catch(() => {})
    throw err
  }
  const old = replaced.flatMap((r) => [r.front_path, r.left_path, r.right_path]).filter((p): p is string => Boolean(p))
  if (old.length) await storage.remove(FACE_BUCKET, old).catch(() => {})
}

/**
 * Handle one submission: { front, left, right } base64 images (only `front`
 * for signup and the voluntary check). Never fails on
 * engine trouble — an unavailable or failing engine stores a `review` attempt
 * (signup: `pending_photos`) with error engine_unavailable / engine_error.
 * DB errors propagate.
 */
export async function submitFaceVerification(userId: string, body: unknown): Promise<SubmitResult> {
  const c = await loadContext(userId)
  if (!c) return { httpStatus: 404, body: { error: 'user_not_found' } }
  let source: FaceSource
  if (c.requiredAt != null) {
    if (c.requiredLatest === 'review') return { httpStatus: 409, body: { error: 'already_in_review' } }
    source = 'admin'
  } else if (signupAllowed(c) && (!c.signupDone || c.signupPending)) {
    source = 'signup'
  } else if (c.setupComplete && !c.verified) {
    // Voluntary: wants the badge. One attempt in the admin queue at a time.
    if (c.inReview) return { httpStatus: 409, body: { error: 'already_in_review' } }
    source = 'self'
  } else {
    return { httpStatus: 409, body: { error: 'not_required' } }
  }

  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const poses = posesFor(source)
  const images: Partial<Record<Pose, { data: Buffer; width: number }>> = {}
  for (const pose of poses) {
    const raw = decodeBase64Image(input[pose])
    if (!raw) return { httpStatus: 400, body: { error: 'invalid_image', pose } }
    if (raw.length > MAX_SELFIE_BYTES) return { httpStatus: 413, body: { error: 'image_too_large', pose } }
    const img = await reencode(raw)
    if (!img) return { httpStatus: 400, body: { error: 'invalid_image', pose } }
    images[pose] = img
  }

  // Engine trouble: admin / voluntary flow → review now; signup → captured, reviewed once photos exist.
  const engineFallback = async (error: 'engine_unavailable' | 'engine_error', extra: Partial<AttemptFields> = {}): Promise<SubmitResult> => {
    if (source === 'signup') {
      await recordAttempt(userId, images, { status: 'pending_photos', source, error, ...extra })
      return { httpStatus: 200, body: { status: 'captured' } }
    }
    await recordAttempt(userId, images, { status: 'review', source, error, ...extra })
    return { httpStatus: 200, body: { status: 'review' } }
  }

  if (!faceEngineAvailable()) return engineFallback('engine_unavailable')

  let selfies: Selfies
  try {
    const analysed: Partial<Selfies> = {}
    for (const pose of poses) {
      const image = images[pose]!
      analysed[pose] = { faces: await analyzeFaces(image.data), width: image.width }
    }
    selfies = analysed as Selfies
  } catch (err) {
    console.error('[faceVerify] engine failed on selfies:', (err as Error)?.message ?? err)
    return engineFallback('engine_error')
  }

  const failure = validateSelfies(selfies, yawLimitsFromEnv())
  if (failure) {
    return {
      httpStatus: 422,
      body: { error: 'face_check_failed', code: failure.code, ...(failure.pose ? { pose: failure.pose } : {}) },
    }
  }

  const front = largestFace(selfies.front.faces)!
  const yaws = {
    yaw_front: front.yaw,
    yaw_left: selfies.left ? largestFace(selfies.left.faces)!.yaw : null,
    yaw_right: selfies.right ? largestFace(selfies.right.faces)!.yaw : null,
  }
  const thresholds = thresholdsFromEnv()

  if (source === 'signup') {
    const selfConsistency = selfConsistencyOf(selfies)
    await recordAttempt(userId, images, {
      status: 'pending_photos', source, self_consistency: selfConsistency, ...yaws,
      error: selfConsistency != null && selfConsistency < thresholds.selfMin ? 'self_inconsistent' : null,
      ref_embedding: front.embedding,
    })
    return { httpStatus: 200, body: { status: 'captured' } }
  }

  let profiles: Float32Array[]
  try {
    profiles = await profileEmbeddings(userId)
  } catch (err) {
    console.error('[faceVerify] engine failed on profile photos:', (err as Error)?.message ?? err)
    return engineFallback('engine_error', yaws)
  }

  const d = decide(selfies, profiles, thresholds)
  if (d.status === 'rejected') {
    // Good selfies, clearly another person in the profile photos: keep the
    // selfie as the reference and make the user replace the photos.
    await recordAttempt(userId, images, {
      status: 'pending_photos', source,
      profile_match: d.profileMatch, self_consistency: d.selfConsistency, ...yaws,
      error: 'profile_mismatch', ref_embedding: front.embedding,
    })
    await requireOwnPhoto(userId)
    return { httpStatus: 200, body: { status: 'photo_required' } }
  }
  await recordAttempt(userId, images, {
    status: d.status, source,
    profile_match: d.profileMatch,
    self_consistency: d.selfConsistency,
    ...yaws,
    error: d.error,
  })
  return { httpStatus: 200, body: { status: d.status } }
}

// ── Signup evaluation (after profile photos are confirmed) ────────────────────

// Errors a later, better profile photo can fix; anything else stays in review.
const RETRYABLE_REVIEW_ERRORS = new Set([null, 'no_profile_face'])

type EvalRow = {
  id: string; status: string; source: FaceSource; error: string | null; self_consistency: number | null
  ref_embedding: number[] | null; decided_at: Date | null
}

/**
 * The selfies are fine and the profile photos clearly show someone else: the
 * photos are what has to change. Pauses the profile, removes every photo (a
 * removed photo can't be uploaded again) and tells the user. Best-effort; a
 * user who is already paused or banned is left as is.
 */
async function requireOwnPhoto(userId: string): Promise<void> {
  try {
    await pauseForPhotoReview(userId, notifyUserFacePhotoMismatch)
  } catch (err) {
    console.error('[faceVerify] pause for photo mismatch failed:', (err as Error)?.message ?? err)
  }
}

/**
 * Compare the user's kept selfie with their current profile photos. Runs for a
 * `pending_photos` attempt (signup selfie waiting for the first photo, or any
 * attempt whose photos were a clear mismatch), and re-runs for an undecided
 * signup `review` whose cause a new photo could fix (weak match / no face).
 * passed → face_verified_at = now() (an admin's requirement is lifted).
 * A clear mismatch → photo_required: the attempt keeps waiting
 * (pending_photos, error profile_mismatch) and the user has to upload their
 * own photo, which runs this again. Anything else → review.
 * Returns the outcome, or null when there was nothing to evaluate.
 * Engine failures throw for re-evaluations; a pending attempt goes to review.
 */
export async function evaluateSignupVerification(userId: string): Promise<'passed' | 'review' | 'photo_required' | null> {
  const [row] = await sql<EvalRow[]>`
    select id, status, source, error, self_consistency, ref_embedding, decided_at
    from face_verifications
    where user_id = ${userId} and (source = 'signup' or status = 'pending_photos')
    order by created_at desc limit 1`
  if (!row || row.decided_at) return null
  const pending = row.status === 'pending_photos'
  const retryReview = row.source === 'signup' && row.status === 'review'
    && RETRYABLE_REVIEW_ERRORS.has(row.error) && row.ref_embedding != null
  if (!pending && !retryReview) return null
  if (row.source === 'admin') {
    // Only while the requirement stands (an admin may have lifted or approved it).
    const [u] = await sql<{ required: boolean }[]>`
      select face_verification_required_at is not null as required from users where id = ${userId}`
    if (!u?.required) return null
  }

  const setResult = async (status: 'passed' | 'review' | 'pending_photos', profileMatch: number | null, error: string | null) => {
    return sql.begin(async (tx) => {
      const rows = await tx`
        update face_verifications set status = ${status}, profile_match = ${profileMatch}, error = ${error}
        where id = ${row.id} and status = ${row.status} and decided_at is null
        returning id`
      if (rows.length && status === 'passed') {
        if (row.source === 'admin') {
          await tx`update users set face_verified_at = now(), face_verification_required_at = null where id = ${userId}`
        } else {
          await tx`update users set face_verified_at = now() where id = ${userId}`
        }
      }
      return rows.length > 0
    })
  }
  const review = async (profileMatch: number | null, error: string | null) =>
    (await setResult('review', profileMatch, error)) ? 'review' as const : null

  // Captured without a usable reference (engine was down, or the reference
  // expired with the selfies): an admin has to look.
  if (!row.ref_embedding) return review(null, row.error === 'profile_mismatch' ? 'reference_expired' : row.error ?? 'reference_expired')
  if (!faceEngineAvailable()) return pending ? review(null, 'engine_unavailable') : null

  let profiles: Float32Array[]
  try {
    profiles = await profileEmbeddings(userId)
  } catch (err) {
    if (!pending) throw err
    console.error('[faceVerify] engine failed on profile photos:', (err as Error)?.message ?? err)
    return review(null, 'engine_error')
  }
  if (profiles.length === 0) return review(null, 'no_profile_face')

  const ref = Float32Array.from(row.ref_embedding)
  const profileMatch = Math.max(...profiles.map((e) => cosineSim(ref, e)))
  const thresholds = thresholdsFromEnv()
  const selfOk = row.error !== 'self_inconsistent' && (row.self_consistency == null || row.self_consistency >= thresholds.selfMin)
  const outcome = matchOutcome(profileMatch, selfOk, thresholds)
  if (outcome === 'passed') return (await setResult('passed', profileMatch, null)) ? 'passed' : null
  if (outcome === 'rejected') {
    if (!(await setResult('pending_photos', profileMatch, 'profile_mismatch'))) return null
    await requireOwnPhoto(userId)
    return 'photo_required'
  }
  return review(profileMatch, row.error === 'self_inconsistent' ? 'self_inconsistent' : null)
}

// One evaluation at a time per user; a request arriving mid-run queues one more.
const running = new Map<string, Promise<unknown>>()

/**
 * Fire-and-forget evaluation after a profile photo is confirmed. Never throws,
 * never delays the photo request. Tracked so tests (resetDb) can settle it.
 */
export function scheduleFaceEvaluation(userId: string, log?: FastifyBaseLogger): void {
  const prev = running.get(userId) ?? Promise.resolve()
  const next = prev
    .then(() => evaluateSignupVerification(userId))
    .catch((err) => {
      if (log) log.warn({ err: (err as Error)?.message ?? err, userId }, 'face evaluation failed')
      else console.error('[faceVerify] evaluation failed:', (err as Error)?.message ?? err)
    })
    .finally(() => {
      if (running.get(userId) === next) running.delete(userId)
    })
  running.set(userId, next)
  trackMessageWork(next)
}
