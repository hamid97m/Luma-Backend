import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../src/bot.js', () => ({
  notifyFaceVerifyRequired: vi.fn(() => Promise.resolve()),
  notifyFaceVerifyRejected: vi.fn(() => Promise.resolve()),
  getBotUsername: vi.fn(() => 'luma_bot'),
}))
vi.mock('../src/faceVerify/engine.js', () => ({
  analyzeFaces: vi.fn(), faceEngineAvailable: vi.fn(() => false), cosine: vi.fn(),
}))

import { buildApp } from '../src/server.js'
import { notifyFaceVerifyRequired, notifyFaceVerifyRejected } from '../src/bot.js'
import { verifyToken } from '../src/storage.js'
import { getVerificationStatus } from '../src/faceVerify/service.js'
import { resetDb, createUser, createPhoto, insertRow, sql } from './helpers/db.js'
import { adminHeaders } from './helpers/admin.js'

const ADMIN_ID = '00000000-0000-0000-0000-00000000a001'

describe('admin face verification', () => {
  let app: Awaited<ReturnType<typeof buildApp>>
  let headers: Record<string, string>

  beforeEach(async () => {
    vi.clearAllMocks()
    await resetDb()
    process.env.ADMIN_JWT_SECRET = 'test-secret'
    app = await buildApp()
    headers = adminHeaders(ADMIN_ID)
  })

  const userRow = async (id: string) =>
    (await sql`select face_verification_required_at, face_verified_at from users where id = ${id}`)[0]

  describe('require / cancel', () => {
    it('requires once (DM in their language), idempotent on repeat', async () => {
      const u = await createUser({ telegram_id: 100, allows_write_to_pm: true, locale: 'en' })
      const res = await app.inject({ method: 'POST', url: `/admin/users/${u.id}/face-verification`, headers })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ ok: true, faceVerificationRequiredAt: expect.any(String) })
      const first = (await userRow(u.id)).face_verification_required_at
      expect(first).toBeTruthy()
      expect(notifyFaceVerifyRequired).toHaveBeenCalledWith(100, 'en')

      const again = await app.inject({ method: 'POST', url: `/admin/users/${u.id}/face-verification`, headers })
      expect(again.statusCode).toBe(200)
      expect((await userRow(u.id)).face_verification_required_at).toEqual(first)
      expect(notifyFaceVerifyRequired).toHaveBeenCalledTimes(1)
    })

    it('does not DM a seed user', async () => {
      const seed = await createUser({ telegram_id: -7, is_seed: true })
      await app.inject({ method: 'POST', url: `/admin/users/${seed.id}/face-verification`, headers })
      expect(notifyFaceVerifyRequired).not.toHaveBeenCalled()
    })

    it('cancels the requirement', async () => {
      const u = await createUser({ face_verification_required_at: new Date() })
      const res = await app.inject({ method: 'DELETE', url: `/admin/users/${u.id}/face-verification`, headers })
      expect(res.json()).toEqual({ ok: true })
      expect((await userRow(u.id)).face_verification_required_at).toBeNull()
    })

    it('404 for unknown / malformed ids; 401 without a token', async () => {
      for (const id of ['00000000-0000-0000-0000-000000000000', 'nope']) {
        expect((await app.inject({ method: 'POST', url: `/admin/users/${id}/face-verification`, headers })).statusCode).toBe(404)
        expect((await app.inject({ method: 'DELETE', url: `/admin/users/${id}/face-verification`, headers })).statusCode).toBe(404)
      }
      const u = await createUser()
      expect((await app.inject({ method: 'POST', url: `/admin/users/${u.id}/face-verification` })).statusCode).toBe(401)
    })
  })

  describe('list', () => {
    it('defaults to the review queue, with scores, signed selfie URLs and the main photo', async () => {
      const u = await createUser({ name: 'Sara', gender: 'woman' })
      await createPhoto(u.id, 0, { url: 'https://img/main.jpg' })
      await createPhoto(u.id, 1, { url: 'https://img/2.jpg' })
      const r = await insertRow('face_verifications', {
        user_id: u.id, status: 'review', profile_match: 0.31, self_consistency: 0.6,
        yaw_front: 0.01, yaw_left: 0.5, yaw_right: -0.45,
        front_path: `${u.id}/x-front.jpg`, left_path: `${u.id}/x-left.jpg`, right_path: `${u.id}/x-right.jpg`,
      })
      await insertRow('face_verifications', { user_id: u.id, status: 'passed' })

      const res = await app.inject({ method: 'GET', url: '/admin/face-verifications', headers })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(body.total).toBe(1)
      const item = body.items[0]
      expect(item).toMatchObject({
        id: r.id, status: 'review', source: 'admin', error: null, decidedAt: null,
        user: { id: u.id, name: 'Sara', gender: 'woman', photoUrl: 'https://img/main.jpg' },
      })
      expect(item.profileMatch).toBeCloseTo(0.31)
      expect(item.selfConsistency).toBeCloseTo(0.6)
      expect(item.yawRight).toBeCloseTo(-0.45)
      const token = item.frontUrl.split('/media-private/')[1]
      expect(verifyToken(token, 'get')).toMatchObject({ b: 'face-verification', p: `${u.id}/x-front.jpg` })
      expect(item.leftUrl).toContain('/media-private/')
    })

    it('selfie URLs are null once deleted; filters by status / source; validates them', async () => {
      const u = await createUser()
      await insertRow('face_verifications', {
        user_id: u.id, status: 'approved', front_path: `${u.id}/a-front.jpg`, photos_deleted_at: new Date(),
      })
      await insertRow('face_verifications', { user_id: u.id, status: 'pending_photos', source: 'signup' })

      const approved = await app.inject({ method: 'GET', url: '/admin/face-verifications?status=approved', headers })
      expect(approved.json().items[0]).toMatchObject({ frontUrl: null, leftUrl: null, rightUrl: null, user: { photoUrl: null } })

      const all = await app.inject({ method: 'GET', url: '/admin/face-verifications?status=all', headers })
      expect(all.json().total).toBe(2)
      const signup = await app.inject({ method: 'GET', url: '/admin/face-verifications?status=all&source=signup', headers })
      expect(signup.json().items.map((i: any) => i.status)).toEqual(['pending_photos'])
      await insertRow('face_verifications', { user_id: u.id, status: 'review', source: 'self' })
      const self = await app.inject({ method: 'GET', url: '/admin/face-verifications?status=all&source=self', headers })
      expect(self.json().items.map((i: any) => [i.status, i.source])).toEqual([['review', 'self']])
      const pending = await app.inject({ method: 'GET', url: '/admin/face-verifications?status=pending_photos', headers })
      expect(pending.json().total).toBe(1)

      expect((await app.inject({ method: 'GET', url: '/admin/face-verifications?status=x', headers })).json())
        .toEqual({ error: 'invalid_status' })
      expect((await app.inject({ method: 'GET', url: '/admin/face-verifications?source=x', headers })).json())
        .toEqual({ error: 'invalid_source' })
    })

    it('carries the photo the AI check removed (signed evidence URL), in the list and the user detail', async () => {
      const u = await createUser()
      const pid = '00000000-0000-0000-0000-0000000000f1'
      await insertRow('photo_ai_checks', {
        photo_id: pid, user_id: u.id, approved: false, reason: 'no_face', evidence_path: `${u.id}/${pid}`,
      })
      await insertRow('face_verifications', { user_id: u.id, status: 'review', source: 'signup', error: 'no_profile_face' })
      const other = await createUser()
      await insertRow('face_verifications', { user_id: other.id, status: 'review', created_at: new Date(Date.now() - 5000) })

      const res = await app.inject({ method: 'GET', url: '/admin/face-verifications', headers })
      const [item, plain] = res.json().items
      expect(item.user.photoUrl).toBeNull()
      expect(item.removedPhoto).toMatchObject({ reason: 'no_face', removedAt: expect.any(String) })
      const token = item.removedPhoto.url.split('/media-private/')[1]
      expect(verifyToken(token, 'get')).toMatchObject({ b: 'photo-ai-evidence', p: `${u.id}/${pid}` })
      expect(plain.removedPhoto).toBeNull()

      const detail = await app.inject({ method: 'GET', url: `/admin/users/${u.id}`, headers })
      expect(detail.json().faceVerificationLatest.removedPhoto).toMatchObject({ reason: 'no_face' })
    })

    it('paginates with limit / offset', async () => {
      const u = await createUser()
      for (let i = 0; i < 3; i++) {
        await insertRow('face_verifications', { user_id: u.id, status: 'review', created_at: new Date(Date.now() - i * 1000) })
      }
      const res = await app.inject({ method: 'GET', url: '/admin/face-verifications?limit=2&offset=2', headers })
      expect(res.json().total).toBe(3)
      expect(res.json().items).toHaveLength(1)
    })
  })

  describe('approve / reject', () => {
    it('approve: verified, requirement cleared, decided_by recorded; only review items', async () => {
      const u = await createUser({ face_verification_required_at: new Date() })
      const r = await insertRow('face_verifications', { user_id: u.id, status: 'review' })
      const res = await app.inject({ method: 'POST', url: `/admin/face-verifications/${r.id}/approve`, headers })
      expect(res.json()).toEqual({ ok: true })
      const row = await userRow(u.id)
      expect(row.face_verification_required_at).toBeNull()
      expect(row.face_verified_at).toBeTruthy()
      const [f] = await sql`select status, decided_by, decided_at from face_verifications where id = ${r.id}`
      expect(f).toMatchObject({ status: 'approved', decided_by: ADMIN_ID })
      expect(f.decided_at).toBeTruthy()
      const again = await app.inject({ method: 'POST', url: `/admin/face-verifications/${r.id}/approve`, headers })
      expect(again.statusCode).toBe(409)
      expect(again.json()).toEqual({ error: 'not_in_review' })
    })

    it('reject (admin source): user stays required, sees rejected, gets a DM', async () => {
      const u = await createUser({
        telegram_id: 200, allows_write_to_pm: true, face_verification_required_at: new Date(Date.now() - 60_000),
      })
      const r = await insertRow('face_verifications', { user_id: u.id, status: 'review' })
      const res = await app.inject({ method: 'POST', url: `/admin/face-verifications/${r.id}/reject`, headers })
      expect(res.json()).toEqual({ ok: true })
      expect((await userRow(u.id)).face_verification_required_at).toBeTruthy()
      expect((await sql`select status from face_verifications where id = ${r.id}`)[0].status).toBe('rejected')
      expect(notifyFaceVerifyRejected).toHaveBeenCalledWith(200, null)
      expect(await getVerificationStatus(u.id)).toMatchObject({ required: true, state: 'rejected' })
    })

    it('reject (signup source): starts the blocking requirement and the status shows rejected', async () => {
      const u = await createUser({ telegram_id: 300, allows_write_to_pm: true })
      const r = await insertRow('face_verifications', { user_id: u.id, status: 'review', source: 'signup' })
      await app.inject({ method: 'POST', url: `/admin/face-verifications/${r.id}/reject`, headers })
      expect((await userRow(u.id)).face_verification_required_at).toBeTruthy()
      expect(notifyFaceVerifyRejected).toHaveBeenCalledWith(300, null)
      expect(await getVerificationStatus(u.id)).toMatchObject({ required: true, state: 'rejected' })
    })

    it('reject (self source): the voluntary check becomes a blocking requirement, with the DM', async () => {
      const u = await createUser({ telegram_id: 350, allows_write_to_pm: true })
      const r = await insertRow('face_verifications', { user_id: u.id, status: 'review', source: 'self' })
      const res = await app.inject({ method: 'POST', url: `/admin/face-verifications/${r.id}/reject`, headers })
      expect(res.json()).toEqual({ ok: true })
      expect((await userRow(u.id)).face_verification_required_at).toBeTruthy()
      expect(notifyFaceVerifyRejected).toHaveBeenCalledWith(350, null)
      expect(await getVerificationStatus(u.id)).toMatchObject({ required: true, state: 'rejected', verified: false })
    })

    it('approve (self source): verified, still not required', async () => {
      const u = await createUser()
      await createPhoto(u.id, 0)
      const r = await insertRow('face_verifications', { user_id: u.id, status: 'review', source: 'self' })
      await app.inject({ method: 'POST', url: `/admin/face-verifications/${r.id}/approve`, headers })
      expect(await getVerificationStatus(u.id)).toMatchObject({ required: false, verified: true })
    })

    it('reject of an admin review whose requirement was cancelled: no DM', async () => {
      const u = await createUser({ telegram_id: 400, allows_write_to_pm: true })
      const r = await insertRow('face_verifications', { user_id: u.id, status: 'review' })
      await app.inject({ method: 'POST', url: `/admin/face-verifications/${r.id}/reject`, headers })
      expect(notifyFaceVerifyRejected).not.toHaveBeenCalled()
    })

    it('404 for unknown / malformed ids', async () => {
      for (const id of ['00000000-0000-0000-0000-000000000000', 'nope']) {
        for (const action of ['approve', 'reject']) {
          const res = await app.inject({ method: 'POST', url: `/admin/face-verifications/${id}/${action}`, headers })
          expect(res.statusCode).toBe(404)
        }
      }
    })
  })

  it('user detail carries the face verification fields (top level)', async () => {
    const u = await createUser({ face_verification_required_at: '2026-12-10T00:00:00Z' })
    let res = await app.inject({ method: 'GET', url: `/admin/users/${u.id}`, headers })
    expect(res.json()).toMatchObject({ faceVerificationRequiredAt: expect.any(String), faceVerifiedAt: null, faceVerificationLatest: null })

    await insertRow('face_verifications', { user_id: u.id, status: 'review', created_at: new Date(Date.now() - 5000) })
    const latest = await insertRow('face_verifications', { user_id: u.id, status: 'rejected', source: 'signup' })
    res = await app.inject({ method: 'GET', url: `/admin/users/${u.id}`, headers })
    expect(res.json().faceVerificationLatest).toMatchObject({ id: latest.id, status: 'rejected', source: 'signup', frontUrl: null })
    expect(res.json().faceVerificationLatest).not.toHaveProperty('user')
  })

  it('moderation config exposes and updates faceVerifySignup', async () => {
    let res = await app.inject({ method: 'GET', url: '/admin/moderation/config', headers })
    expect(res.json().faceVerifySignup).toBe(true)
    res = await app.inject({ method: 'PUT', url: '/admin/moderation/config', headers, payload: { faceVerifySignup: false } })
    expect(res.statusCode).toBe(200)
    expect(res.json().faceVerifySignup).toBe(false)
    expect((await sql`select face_verify_signup from moderation_config`)[0].face_verify_signup).toBe(false)
    res = await app.inject({ method: 'PUT', url: '/admin/moderation/config', headers, payload: { faceVerifySignup: 'yes' } })
    expect(res.json()).toEqual({ error: 'invalid_face_verify_signup' })
  })
})
