import { FastifyInstance } from 'fastify'
import { sql, isUuid } from '../../db.js'
import * as storage from '../../storage.js'
import { FACE_BUCKET, type FaceSource } from '../../faceVerify/service.js'
import { EVIDENCE_BUCKET } from '../../moderation/photoAiCheck.js'
import { notifyUserFaceVerifyRequired, notifyUserFaceVerifyRejected } from '../../notify/userNotify.js'
import type { Locale } from '../../i18n/index.js'

const SIGNED_URL_TTL_S = 3600
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100
const STATUSES = ['review', 'passed', 'approved', 'rejected', 'pending_photos', 'all'] as const
const SOURCES = ['admin', 'signup', 'self'] as const

/** Short-lived read URL for a stored selfie; null once deleted (or unsafe path). */
function selfieUrl(path: string | null, deletedAt: unknown): string | null {
  if (!path || deletedAt) return null
  try {
    return storage.createSignedUrl(FACE_BUCKET, path, SIGNED_URL_TTL_S)
  } catch {
    return null
  }
}

/**
 * The photo the AI photo check last removed from this user (its private evidence
 * copy), so an admin still sees what the selfie should be compared with when the
 * profile has no photo left. Null when nothing was removed or the copy is gone.
 */
function removedPhoto(r: any) {
  if (!r.removed_evidence_path) return null
  try {
    return {
      url: storage.createSignedUrl(EVIDENCE_BUCKET, r.removed_evidence_path, SIGNED_URL_TTL_S),
      reason: (r.removed_reason ?? null) as string | null,
      removedAt: r.removed_at ?? null,
    }
  } catch {
    return null
  }
}

/** Columns for removedPhoto(): the user's latest rejected photo check that kept evidence. */
const removedPhotoColumns = (userId: any) => sql`
  (select c.evidence_path from photo_ai_checks c
    where c.user_id = ${userId} and c.approved = false and c.evidence_path is not null
    order by c.created_at desc limit 1) as removed_evidence_path,
  (select c.reason from photo_ai_checks c
    where c.user_id = ${userId} and c.approved = false and c.evidence_path is not null
    order by c.created_at desc limit 1) as removed_reason,
  (select c.created_at from photo_ai_checks c
    where c.user_id = ${userId} and c.approved = false and c.evidence_path is not null
    order by c.created_at desc limit 1) as removed_at`

/** One face_verifications row as the admin API returns it (camelCase). */
export function toFaceVerificationItem(r: any) {
  return {
    id: r.id as string,
    userId: r.user_id as string,
    status: r.status as 'passed' | 'review' | 'approved' | 'rejected' | 'pending_photos',
    source: r.source as FaceSource,
    profileMatch: (r.profile_match ?? null) as number | null,
    selfConsistency: (r.self_consistency ?? null) as number | null,
    yawFront: (r.yaw_front ?? null) as number | null,
    yawLeft: (r.yaw_left ?? null) as number | null,
    yawRight: (r.yaw_right ?? null) as number | null,
    error: (r.error ?? null) as string | null,
    frontUrl: selfieUrl(r.front_path, r.photos_deleted_at),
    leftUrl: selfieUrl(r.left_path, r.photos_deleted_at),
    rightUrl: selfieUrl(r.right_path, r.photos_deleted_at),
    photosDeletedAt: r.photos_deleted_at ?? null,
    removedPhoto: removedPhoto(r),
    decidedBy: (r.decided_by ?? null) as string | null,
    decidedAt: r.decided_at ?? null,
    createdAt: r.created_at,
  }
}

/** Latest attempt for the admin user detail, or null. Throws on DB error. */
export async function latestFaceVerification(userId: string) {
  const [row] = await sql`
    select f.*, ${removedPhotoColumns(sql`f.user_id`)}
    from face_verifications f where f.user_id = ${userId}
    order by f.created_at desc limit 1`
  return row ? toFaceVerificationItem(row) : null
}

type NotifyRow = { id: string; telegram_id: number | null; allows_write_to_pm: boolean | null; locale: Locale | null }

export async function adminFaceVerificationRoutes(app: FastifyInstance) {
  // Require: idempotent — the first call stamps required_at and notifies; a
  // repeat keeps the original timestamp and sends nothing.
  app.post('/users/:id/face-verification', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!isUuid(id)) return reply.status(404).send({ error: 'user_not_found' })
    let newly: (NotifyRow & { face_verification_required_at: Date }) | undefined
    let existing: { face_verification_required_at: Date | null } | undefined
    try {
      ;[newly] = await sql<(NotifyRow & { face_verification_required_at: Date })[]>`
        update users set face_verification_required_at = now()
        where id = ${id} and face_verification_required_at is null
        returning id, telegram_id, allows_write_to_pm, locale, face_verification_required_at`
      if (!newly) {
        ;[existing] = await sql<{ face_verification_required_at: Date | null }[]>`
          select face_verification_required_at from users where id = ${id}`
      }
    } catch (err) {
      req.log.error({ err }, 'face verification require failed')
      return reply.status(500).send({ error: 'face_verification_require_failed' })
    }
    if (newly) {
      notifyUserFaceVerifyRequired(newly).catch((err) =>
        console.error('[admin] notifyFaceVerifyRequired failed:', err?.message ?? err))
      return { ok: true, faceVerificationRequiredAt: newly.face_verification_required_at }
    }
    if (!existing) return reply.status(404).send({ error: 'user_not_found' })
    return { ok: true, faceVerificationRequiredAt: existing.face_verification_required_at }
  })

  // Cancel the requirement (no notification). Pending review rows stay in the queue.
  app.delete('/users/:id/face-verification', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!isUuid(id)) return reply.status(404).send({ error: 'user_not_found' })
    let row: { id: string } | undefined
    try {
      ;[row] = await sql<{ id: string }[]>`
        update users set face_verification_required_at = null where id = ${id} returning id`
    } catch (err) {
      req.log.error({ err }, 'face verification cancel failed')
      return reply.status(500).send({ error: 'face_verification_cancel_failed' })
    }
    if (!row) return reply.status(404).send({ error: 'user_not_found' })
    return { ok: true }
  })

  // Queue. ?status=review (default)|passed|approved|rejected|pending_photos|all
  //        &source=admin|signup|self (optional) &limit=20 &offset=0
  app.get('/face-verifications', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>
    const status = (q.status ?? 'review') as (typeof STATUSES)[number]
    if (!STATUSES.includes(status)) return reply.status(400).send({ error: 'invalid_status' })
    const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(q.limit ?? '', 10) || DEFAULT_LIMIT))
    const offset = Math.max(0, parseInt(q.offset ?? '', 10) || 0)
    const source = q.source || undefined
    if (source !== undefined && !(SOURCES as readonly string[]).includes(source)) {
      return reply.status(400).send({ error: 'invalid_source' })
    }
    const filter = sql`where true
      ${status === 'all' ? sql`` : sql`and f.status = ${status}`}
      ${source ? sql`and f.source = ${source}` : sql``}`

    try {
      const [rows, [{ count }]] = await Promise.all([
        sql`
          select f.*, u.name as user_name, u.gender as user_gender,
                 u.face_verification_required_at as user_required_at, u.face_verified_at as user_verified_at,
                 (select p.url from user_photos p where p.user_id = f.user_id order by p.position asc limit 1) as user_photo,
                 ${removedPhotoColumns(sql`f.user_id`)}
          from face_verifications f
          join users u on u.id = f.user_id
          ${filter}
          order by f.created_at desc
          limit ${limit} offset ${offset}`,
        sql<{ count: number }[]>`select count(*)::int as count from face_verifications f ${filter}`,
      ])
      return {
        items: rows.map((r: any) => ({
          ...toFaceVerificationItem(r),
          user: {
            id: r.user_id,
            name: r.user_name,
            gender: r.user_gender,
            photoUrl: r.user_photo ?? null,
            faceVerificationRequiredAt: r.user_required_at ?? null,
            faceVerifiedAt: r.user_verified_at ?? null,
          },
        })),
        total: count,
        limit,
        offset,
      }
    } catch (err) {
      req.log.error({ err }, 'face verifications fetch failed')
      return reply.status(500).send({ error: 'face_verifications_fetch_failed' })
    }
  })

  // Approve a review item: the user is verified and the requirement lifted.
  app.post('/face-verifications/:id/approve', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!isUuid(id)) return reply.status(404).send({ error: 'not_found' })
    try {
      const outcome = await sql.begin(async (tx) => {
        const [row] = await tx<{ user_id: string; status: string }[]>`
          select user_id, status from face_verifications where id = ${id} for update`
        if (!row) return 'not_found' as const
        if (row.status !== 'review') return 'not_in_review' as const
        await tx`
          update face_verifications set status = 'approved', decided_by = ${req.adminId ?? null}, decided_at = now()
          where id = ${id}`
        await tx`
          update users set face_verified_at = now(), face_verification_required_at = null
          where id = ${row.user_id}`
        return 'ok' as const
      })
      if (outcome === 'not_found') return reply.status(404).send({ error: 'not_found' })
      if (outcome === 'not_in_review') return reply.status(409).send({ error: 'not_in_review' })
      return { ok: true }
    } catch (err) {
      req.log.error({ err }, 'face verification approve failed')
      return reply.status(500).send({ error: 'face_verification_approve_failed' })
    }
  })

  // Reject a review item: the user is (or, for a signup / voluntary attempt, becomes)
  // required, sees "not accepted, try again" and gets a DM / push.
  app.post('/face-verifications/:id/reject', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!isUuid(id)) return reply.status(404).send({ error: 'not_found' })
    let outcome: 'not_found' | 'not_in_review' | { user: NotifyRow | null }
    try {
      outcome = await sql.begin(async (tx) => {
        const [row] = await tx<{ user_id: string; status: string; source: string }[]>`
          select user_id, status, source from face_verifications where id = ${id} for update`
        if (!row) return 'not_found' as const
        if (row.status !== 'review') return 'not_in_review' as const
        await tx`
          update face_verifications set status = 'rejected', decided_by = ${req.adminId ?? null}, decided_at = now()
          where id = ${id}`
        // A signup or voluntary attempt never blocked the user; rejecting it starts the
        // normal blocking re-verification (same now() as decided_at, so the
        // status screen shows "not accepted, try again").
        if (row.source !== 'admin') {
          await tx`
            update users set face_verification_required_at = coalesce(face_verification_required_at, now())
            where id = ${row.user_id}`
        }
        const [user] = await tx<NotifyRow[]>`
          select id, telegram_id, allows_write_to_pm, locale from users
          where id = ${row.user_id} and face_verification_required_at is not null`
        return { user: user ?? null }
      })
    } catch (err) {
      req.log.error({ err }, 'face verification reject failed')
      return reply.status(500).send({ error: 'face_verification_reject_failed' })
    }
    if (outcome === 'not_found') return reply.status(404).send({ error: 'not_found' })
    if (outcome === 'not_in_review') return reply.status(409).send({ error: 'not_in_review' })
    if (outcome.user) {
      notifyUserFaceVerifyRejected(outcome.user).catch((err) =>
        console.error('[admin] notifyFaceVerifyRejected failed:', err?.message ?? err))
    }
    return { ok: true }
  })
}
