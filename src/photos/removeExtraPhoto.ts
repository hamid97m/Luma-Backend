import { sql } from '../db.js'
import * as storage from '../storage.js'

/** Shift the photos after a freed slot down by one, lowest first so each move
 *  lands on the slot just vacated (UNIQUE(user_id, position)). Best-effort:
 *  errors are logged and ignored. */
export async function compactPhotoPositions(userId: string, freedPosition: number): Promise<void> {
  const remaining = await sql<{ id: string; position: number }[]>`
    select id, position from user_photos
    where user_id = ${userId} and position > ${freedPosition}
    order by position asc`.catch(() => [] as { id: string; position: number }[])

  for (const p of remaining) {
    await sql`update user_photos set position = ${p.position - 1} where id = ${p.id}`
      .catch((err) => console.error('[photos] compact failed:', (err as Error)?.message ?? err))
  }
}

/**
 * Remove one non-main photo (row + file) and compact the rest. Never touches
 * the main photo (position 0), so a profile always keeps at least one photo.
 * Returns true only when this call removed the row. Never throws.
 */
export async function removeExtraPhoto(userId: string, photoId: string): Promise<boolean> {
  try {
    const [row] = await sql<{ position: number }[]>`
      delete from user_photos where id = ${photoId} and user_id = ${userId} and position > 0
      returning position`
    if (!row) return false
    await storage.remove('profile-photos', [`${userId}/${photoId}`]).catch((err) =>
      console.error('[photos] removeExtraPhoto file delete failed:', (err as Error)?.message ?? err))
    await compactPhotoPositions(userId, row.position)
    return true
  } catch (err) {
    console.error('[photos] removeExtraPhoto failed:', (err as Error)?.message ?? err)
    return false
  }
}
