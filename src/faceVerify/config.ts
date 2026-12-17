import { sql } from '../db.js'

/** moderation_config.face_verify_signup — the selfie step during signup.
 *  A failed read counts as off (never blocks onboarding on a DB hiccup). */
export async function isFaceVerifySignupOn(): Promise<boolean> {
  try {
    const [row] = await sql<{ face_verify_signup: boolean }[]>`
      select face_verify_signup from moderation_config where id = true`
    return row?.face_verify_signup ?? false
  } catch {
    return false
  }
}
