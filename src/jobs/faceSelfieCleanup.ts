import { sql } from '../db.js'
import * as storage from '../storage.js'
import { FACE_BUCKET } from '../faceVerify/service.js'

export const DEFAULT_FACE_SELFIE_RETENTION_DAYS = 7

/** FACE_SELFIE_RETENTION_DAYS (default 7; must be a positive number). */
export function faceSelfieRetentionDays(): number {
  const n = Number(process.env.FACE_SELFIE_RETENTION_DAYS)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_FACE_SELFIE_RETENTION_DAYS
}

/**
 * Delete face-verification selfies older than the retention window, clear the
 * signup reference embedding and mark the rows (photos_deleted_at); scores and
 * decisions are kept. A row whose
 * files fail to delete stays unmarked and is retried next run. Read errors throw.
 */
export async function runFaceSelfieCleanupJob(now = new Date()): Promise<{ deleted: number; failed: number }> {
  const cutoff = new Date(now.getTime() - faceSelfieRetentionDays() * 24 * 60 * 60 * 1000)
  const rows = await sql<{ id: string; front_path: string | null; left_path: string | null; right_path: string | null }[]>`
    select id, front_path, left_path, right_path from face_verifications
    where photos_deleted_at is null and created_at < ${cutoff}
    order by created_at asc
    limit 5000`
  let deleted = 0
  let failed = 0
  for (const r of rows) {
    const paths = [r.front_path, r.left_path, r.right_path].filter((p): p is string => Boolean(p))
    try {
      if (paths.length) await storage.remove(FACE_BUCKET, paths)
      await sql`update face_verifications set photos_deleted_at = now(), ref_embedding = null where id = ${r.id}`
      deleted++
    } catch (err) {
      failed++
      console.error('[faceVerify] selfie cleanup failed', { id: r.id, err: (err as Error)?.message ?? err })
    }
  }
  return { deleted, failed }
}
