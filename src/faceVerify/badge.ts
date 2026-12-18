import { sql } from '../db.js'

/**
 * The "verified" badge rule, in one place.
 *
 * A user shows as verified when their face check passed AND at least one of
 * the profile photos that existed at that moment is still there. The selfie
 * was compared with those photos; an upload or a replace inserts a NEW
 * user_photos row (fresh created_at), so once every earlier photo is gone the
 * badge no longer vouches for what the profile shows. Nothing is written when
 * photos change — it is computed where it is read.
 */

/** Boolean SQL expression; `alias` is the users table alias (or name) in scope. */
export function faceVerifiedSql(alias: string) {
  const u = sql(alias)
  return sql`(${u}.face_verified_at is not null and exists (
    select 1 from user_photos vp
    where vp.user_id = ${u}.id and vp.created_at <= ${u}.face_verified_at))`
}

/** Boolean SQL expression: an attempt (any source) is waiting for an admin. */
export function faceInReviewSql(alias: string) {
  const u = sql(alias)
  return sql`exists (
    select 1 from face_verifications fr
    where fr.user_id = ${u}.id and fr.status = 'review' and fr.decided_at is null)`
}

export type FaceVerificationBadge = 'verified' | 'review' | 'none'

/** Text SQL expression for the user's own badge state: 'verified' | 'review' | 'none'. */
export function faceBadgeStateSql(alias: string) {
  return sql`(case when ${faceVerifiedSql(alias)} then 'verified'
                   when ${faceInReviewSql(alias)} then 'review'
                   else 'none' end)`
}

/** Is this user verified by the rule above? False when the user doesn't exist. */
export async function isFaceVerified(userId: string): Promise<boolean> {
  const [row] = await sql<{ verified: boolean }[]>`
    select ${faceVerifiedSql('u')} as verified from users u where u.id = ${userId}`
  return row?.verified === true
}
