import { createHash } from 'node:crypto'
import { sql } from '../db.js'
import * as storage from '../storage.js'

export type PhotoRejectCode = 'duplicate_photo' | 'photo_previously_removed'

const hashBytes = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')

/** Hash of a stored profile photo; null when the file is missing or unreadable. */
async function hashStored(userId: string, photoId: string): Promise<string | null> {
  const data = await storage.download('profile-photos', `${userId}/${photoId}`).catch(() => null)
  return data ? hashBytes(data) : null
}

/** Remember photos a photo-review pause is about to delete. Call before the files go. Never throws. */
export async function rememberRemovedPhotos(userId: string, photoIds: string[]): Promise<void> {
  try {
    const hashes = new Set((await Promise.all(photoIds.map((id) => hashStored(userId, id)))).filter((h) => h !== null))
    if (!hashes.size) return
    await sql`
      insert into removed_photo_hashes ${sql([...hashes].map((hash) => ({ user_id: userId, hash })))}
      on conflict do nothing`
  } catch (err) {
    console.error('[photos] rememberRemovedPhotos failed:', (err as Error)?.message ?? err)
  }
}

/** Allow the removed photos again (an admin resumed the account). Never throws. */
export async function forgetRemovedPhotos(userId: string): Promise<void> {
  await sql`delete from removed_photo_hashes where user_id = ${userId}`.catch((err) =>
    console.error('[photos] forgetRemovedPhotos failed:', (err as Error)?.message ?? err))
}

/**
 * Why a new photo can't be used: the exact file was removed in a photo review,
 * or it is already on the profile (`currentIds`). Null when it is fine, the
 * file is missing, or the check itself fails (fail-open). Byte-exact only.
 */
export async function photoRejectCode(
  userId: string,
  photo: { id: string } | { bytes: Uint8Array },
  currentIds: string[],
): Promise<PhotoRejectCode | null> {
  try {
    const hash = 'bytes' in photo ? hashBytes(photo.bytes) : await hashStored(userId, photo.id)
    if (!hash) return null
    const [removed] = await sql`select 1 from removed_photo_hashes where user_id = ${userId} and hash = ${hash}`
    if (removed) return 'photo_previously_removed'
    const current = await Promise.all(currentIds.map((id) => hashStored(userId, id)))
    return current.includes(hash) ? 'duplicate_photo' : null
  } catch (err) {
    console.error('[photos] photoRejectCode failed:', (err as Error)?.message ?? err)
    return null
  }
}
