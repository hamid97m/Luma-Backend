import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../src/auth.js', () => ({ verifyInitData: vi.fn() }))
vi.mock('../src/moderation/photoAiCheck.js', () => ({ schedulePhotoCheck: vi.fn() }))
vi.mock('../src/bot.js', async (orig) => ({
  ...(await orig<typeof import('../src/bot.js')>()),
  notifyPaused: vi.fn(), fetchTelegramProfilePhoto: vi.fn(),
}))

import { randomUUID } from 'node:crypto'
import { buildApp } from '../src/server.js'
import { fetchTelegramProfilePhoto } from '../src/bot.js'
import { pauseForPhotoReview } from '../src/moderation/autoPause.js'
import { forgetRemovedPhotos } from '../src/photos/photoHashes.js'
import { AUTH, authAs } from './helpers/auth.js'
import { resetDb, createUser, createPhoto, sql } from './helpers/db.js'
import { photoFileExists, seedPhotoFile, withMissingTable } from './helpers/profile.js'

let app: Awaited<ReturnType<typeof buildApp>>
let me: Record<string, any>
const OLD = Buffer.from('old-photo')
const NEW = Buffer.from('new-photo')

beforeEach(async () => {
  await resetDb()
  app = await buildApp()
  me = await createUser()
  authAs(me)
})

async function addPhoto(position: number, bytes: Buffer) {
  const p = await createPhoto(me.id, position)
  await seedPhotoFile(me.id, p.id, bytes)
  return p
}
const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, headers: AUTH, ...(payload ? { payload } : {}) })
async function confirm(bytes: Buffer) {
  const photoId = randomUUID()
  await seedPhotoFile(me.id, photoId, bytes)
  return { photoId, res: await post('/profile/me/photos/confirm', { photoId }) }
}
const paused = async () => (await sql`select paused_at from users where id = ${me.id}`)[0].paused_at !== null

describe('photos removed by a pause', () => {
  beforeEach(async () => {
    await addPhoto(0, OLD)
    await pauseForPhotoReview(me.id)
  })

  it('refuses the same file, keeps the pause and deletes the upload; another photo lifts it', async () => {
    const { photoId, res } = await confirm(OLD)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'photo_previously_removed' })
    expect(photoFileExists(me.id, photoId)).toBe(false)
    expect(await paused()).toBe(true)

    expect((await confirm(NEW)).res.statusCode).toBe(200)
    expect(await paused()).toBe(false)
  })

  it('refuses the same file from Telegram', async () => {
    vi.mocked(fetchTelegramProfilePhoto).mockResolvedValue({ buffer: OLD } as never)
    const res = await post('/profile/me/photos/from-telegram')
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'photo_previously_removed' })
    expect(await paused()).toBe(true)
  })

  it('allows it again after an admin resume, and fails open when the check breaks', async () => {
    const broken = await withMissingTable('removed_photo_hashes', () => confirm(OLD))
    expect(broken.res.statusCode).toBe(200)
    await sql`delete from user_photos where user_id = ${me.id}`
    await forgetRemovedPhotos(me.id)
    expect((await confirm(OLD)).res.statusCode).toBe(200)
  })
})

describe('duplicate photos', () => {
  it('refuses a file already on the profile', async () => {
    await addPhoto(0, OLD)
    const { res } = await confirm(OLD)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'duplicate_photo' })
  })

  it('replace: refuses a copy of another photo and keeps the old one; the same photo is fine', async () => {
    const a = await addPhoto(0, OLD)
    await addPhoto(1, NEW)
    const copy = randomUUID()
    await seedPhotoFile(me.id, copy, NEW)
    const res = await post(`/profile/me/photos/${a.id}/replace`, { newPhotoId: copy })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'duplicate_photo' })
    expect(photoFileExists(me.id, a.id)).toBe(true)

    const same = randomUUID()
    await seedPhotoFile(me.id, same, OLD)
    expect((await post(`/profile/me/photos/${a.id}/replace`, { newPhotoId: same })).statusCode).toBe(200)
  })

  it("does not compare with other users' photos", async () => {
    const other = await createUser()
    const p = await createPhoto(other.id, 0)
    await seedPhotoFile(other.id, p.id, OLD)
    expect((await confirm(OLD)).res.statusCode).toBe(200)
  })
})
