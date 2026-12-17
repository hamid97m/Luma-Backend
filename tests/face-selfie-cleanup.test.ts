import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import * as storage from '../src/storage.js'
import { runFaceSelfieCleanupJob, faceSelfieRetentionDays } from '../src/jobs/faceSelfieCleanup.js'
import { resetDb, createUser, insertRow, sql } from './helpers/db.js'

const file = (p: string) => join(process.env.MEDIA_DIR!, 'private', 'face-verification', ...p.split('/'))
const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 3600_000)

describe('face selfie cleanup job', () => {
  beforeEach(resetDb)
  afterEach(() => { delete process.env.FACE_SELFIE_RETENTION_DAYS })

  async function attempt(userId: string, tag: string, createdAt: Date) {
    const paths = ['front', 'left', 'right'].map((p) => `${userId}/${tag}-${p}.jpg`)
    for (const p of paths) await storage.upload('face-verification', p, Buffer.from('jpg'))
    const row = await insertRow('face_verifications', {
      user_id: userId, status: 'review', source: 'signup', created_at: createdAt,
      front_path: paths[0], left_path: paths[1], right_path: paths[2],
    })
    await sql`update face_verifications set ref_embedding = ${[0.1, 0.2]}::real[] where id = ${row.id}`
    return { row, paths }
  }

  it('deletes selfies older than 7 days, clears the reference, keeps the row and newer files', async () => {
    const u = await createUser()
    const old = await attempt(u.id, 'old', daysAgo(8))
    const fresh = await attempt(u.id, 'new', daysAgo(6))

    expect(await runFaceSelfieCleanupJob()).toEqual({ deleted: 1, failed: 0 })
    for (const p of old.paths) expect(existsSync(file(p))).toBe(false)
    for (const p of fresh.paths) expect(existsSync(file(p))).toBe(true)

    const rows = await sql`select id, photos_deleted_at, ref_embedding, status from face_verifications order by created_at`
    expect(rows[0]).toMatchObject({ id: old.row.id, status: 'review', ref_embedding: null })
    expect(rows[0].photos_deleted_at).toBeTruthy()
    expect(rows[1].photos_deleted_at).toBeNull()
    expect(rows[1].ref_embedding).toHaveLength(2)

    // Idempotent.
    expect(await runFaceSelfieCleanupJob()).toEqual({ deleted: 0, failed: 0 })
  })

  it('retention comes from FACE_SELFIE_RETENTION_DAYS (default 7)', async () => {
    expect(faceSelfieRetentionDays()).toBe(7)
    process.env.FACE_SELFIE_RETENTION_DAYS = '3'
    expect(faceSelfieRetentionDays()).toBe(3)
    const u = await createUser()
    await attempt(u.id, 'x', daysAgo(4))
    expect((await runFaceSelfieCleanupJob()).deleted).toBe(1)
    process.env.FACE_SELFIE_RETENTION_DAYS = '-1'
    expect(faceSelfieRetentionDays()).toBe(7)
  })
})
