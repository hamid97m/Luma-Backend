import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../src/auth.js', () => ({ verifyInitData: vi.fn() }))
vi.mock('../src/faceVerify/engine.js', () => ({
  analyzeFaces: vi.fn(),
  faceEngineAvailable: vi.fn(() => true),
  cosine: vi.fn(),
}))
vi.mock('../src/referrals/rewards.js', () => ({ maybeQualifyReferral: vi.fn() }))
vi.mock('../src/moderation/photoAiCheck.js', () => ({ schedulePhotoCheck: vi.fn() }))

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildApp, isFaceVerifyExempt } from '../src/server.js'
import { analyzeFaces, faceEngineAvailable } from '../src/faceVerify/engine.js'
import { evaluateSignupVerification } from '../src/faceVerify/service.js'
import { isFaceVerified } from '../src/faceVerify/badge.js'
import { settleMessageWork } from '../src/messaging/inflight.js'
import { AUTH, authAs } from './helpers/auth.js'
import { resetDb, createUser, createPhoto, insertRow, sql } from './helpers/db.js'
import { seedPhotoFile } from './helpers/profile.js'
import { emb, face, jpegBase64, goodSelfieFaces, goodFrontFace } from './helpers/faces.js'

let app: Awaited<ReturnType<typeof buildApp>>
let img: string

beforeEach(async () => {
  vi.clearAllMocks()
  vi.mocked(faceEngineAvailable).mockReturnValue(true)
  await resetDb()
  app = await buildApp()
  img ??= await jpegBase64()
})

const selfieFile = (path: string) => join(process.env.MEDIA_DIR!, 'private', 'face-verification', ...path.split('/'))

/** Queue engine results: the selfies (3 for the required check, 1 otherwise) then one entry per profile photo. */
function engineReturns(...results: ReturnType<typeof face>[][]) {
  for (const r of results) vi.mocked(analyzeFaces).mockResolvedValueOnce(r)
}

async function profileWithPhoto(overrides: Record<string, unknown> = {}) {
  const u = await createUser({ face_verification_required_at: new Date(Date.now() - 60_000), ...overrides })
  const p = await createPhoto(u.id, 0)
  await seedPhotoFile(u.id, p.id)
  authAs(u)
  return u
}

const submit = (payload: Record<string, unknown> = { front: img, left: img, right: img }) =>
  app.inject({ method: 'POST', url: '/face-verification', headers: AUTH, payload })
/** What the app sends for signup and the voluntary check: one front selfie. */
const submitFront = () => submit({ front: img })
const status = () => app.inject({ method: 'GET', url: '/face-verification/status', headers: AUTH })
const userRow = async (id: string) =>
  (await sql`select face_verification_required_at, face_verified_at from users where id = ${id}`)[0]
const attempts = (userId: string) =>
  sql`select * from face_verifications where user_id = ${userId} order by created_at`

describe('isFaceVerifyExempt', () => {
  it('allows only the verification endpoints, /auth/me and the push token', () => {
    expect(isFaceVerifyExempt('GET', '/auth/me')).toBe(true)
    expect(isFaceVerifyExempt('GET', '/face-verification/status')).toBe(true)
    expect(isFaceVerifyExempt('POST', '/face-verification')).toBe(true)
    expect(isFaceVerifyExempt('PUT', '/devices/push-token')).toBe(true)
    expect(isFaceVerifyExempt('DELETE', '/devices/push-token')).toBe(true)
    expect(isFaceVerifyExempt('GET', '/discovery')).toBe(false)
    expect(isFaceVerifyExempt('GET', '/profile/me')).toBe(false)
    expect(isFaceVerifyExempt('POST', '/profile/me/photos/confirm')).toBe(false)
    expect(isFaceVerifyExempt('GET', '/face-verification')).toBe(false)
  })
})

describe('gate', () => {
  it('blocks a required user everywhere but the exempt routes', async () => {
    const u = await createUser({ face_verification_required_at: new Date() })
    authAs(u)
    for (const [method, url] of [['GET', '/discovery'], ['GET', '/matches'], ['GET', '/profile/me']] as const) {
      const res = await app.inject({ method, url, headers: AUTH })
      expect(res.statusCode, url).toBe(403)
      expect(res.json()).toEqual({ error: 'face_verification_required' })
    }
    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: AUTH })
    expect(me.statusCode).toBe(200)
    expect(me.json().user.faceVerificationRequired).toBe(true)
    expect((await status()).statusCode).toBe(200)
  })

  it('paused takes precedence: account_paused, and the photo upload that lifts the pause still works', async () => {
    const u = await createUser({ face_verification_required_at: new Date(), paused_at: new Date() })
    authAs(u)
    const disc = await app.inject({ method: 'GET', url: '/discovery', headers: AUTH })
    expect(disc.json()).toEqual({ error: 'account_paused' })
    // The status stays readable (the paused screen asks it why), submitting doesn't.
    const fv = await app.inject({ method: 'GET', url: '/face-verification/status', headers: AUTH })
    expect(fv.json()).toMatchObject({ required: true, photoMismatch: false })
    const sub = await app.inject({ method: 'POST', url: '/face-verification', headers: AUTH, payload: {} })
    expect(sub.json()).toEqual({ error: 'account_paused' })
    // Paused-exempt route reaches its handler (400 for the empty body), not the face gate.
    const confirm = await app.inject({ method: 'POST', url: '/profile/me/photos/confirm', headers: AUTH, payload: {} })
    expect(confirm.statusCode).toBe(400)
  })

  it('a user who is not required is not gated, and profile/auth payloads say so', async () => {
    const u = await createUser()
    authAs(u)
    const res = await app.inject({ method: 'GET', url: '/profile/me', headers: AUTH })
    expect(res.statusCode).toBe(200)
    expect(res.json().faceVerificationRequired).toBe(false)
    expect(res.json()).not.toHaveProperty('face_verification_required_at')
  })
})

describe('GET /face-verification/status', () => {
  it('not required', async () => {
    authAs(await createUser())
    expect((await status()).json()).toEqual({ required: false, state: 'none', verifiedAt: null, verified: false, signupStep: false, photoMismatch: false })
  })

  it('required: none → review → rejected; attempts before the requirement are ignored', async () => {
    const requiredAt = new Date(Date.now() - 60_000)
    const u = await createUser({ face_verification_required_at: requiredAt })
    authAs(u)
    await insertRow('face_verifications', { user_id: u.id, status: 'review', created_at: new Date(Date.now() - 3600_000) })
    expect((await status()).json()).toMatchObject({ required: true, state: 'none' })

    const row = await insertRow('face_verifications', { user_id: u.id, status: 'review' })
    expect((await status()).json()).toMatchObject({ required: true, state: 'review' })

    await sql`update face_verifications set status = 'rejected', decided_at = now() where id = ${row.id}`
    expect((await status()).json()).toMatchObject({ required: true, state: 'rejected' })
  })

  it('verifiedAt is an ISO string', async () => {
    authAs(await createUser({ face_verified_at: '2026-12-01T10:00:00Z' }))
    expect((await status()).json().verifiedAt).toBe('2026-12-01T10:00:00.000Z')
  })

  it('signupStep: on for an unfinished signup until a selfie is captured; off with the setting', async () => {
    const u = await createUser({ age: 0 })
    authAs(u)
    expect((await status()).json().signupStep).toBe(true)
    await sql`update moderation_config set face_verify_signup = false`
    expect((await status()).json().signupStep).toBe(false)
    await sql`update moderation_config set face_verify_signup = true`
    await insertRow('face_verifications', { user_id: u.id, status: 'pending_photos', source: 'signup' })
    expect((await status()).json().signupStep).toBe(false)
  })

  it('/auth/me carries faceVerificationSignup for an unfinished signup', async () => {
    authAs(await createUser({ age: 0 }))
    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: AUTH })
    expect(me.json().user).toMatchObject({ setupComplete: false, faceVerificationSignup: true, faceVerificationRequired: false })
  })
})

describe('POST /face-verification (required)', () => {
  it('409 not_required for a finished user who is already verified', async () => {
    const u = await createUser()
    await createPhoto(u.id, 0)
    await sql`update users set face_verified_at = now() where id = ${u.id}`
    authAs(u)
    const res = await submit()
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'not_required' })
  })

  it('409 already_in_review while waiting for an admin', async () => {
    const u = await profileWithPhoto()
    await insertRow('face_verifications', { user_id: u.id, status: 'review' })
    const res = await submit()
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'already_in_review' })
  })

  it('400 invalid_image names the pose; 413 when too large', async () => {
    await profileWithPhoto()
    let res = await submit({ front: img, left: 'not base64!!', right: img })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_image', pose: 'left' })
    res = await submit({ front: img, left: img, right: Buffer.from('hello world').toString('base64') })
    expect(res.json()).toEqual({ error: 'invalid_image', pose: 'right' })
    res = await submit({ front: Buffer.alloc(1.6 * 1024 * 1024, 1).toString('base64'), left: img, right: img })
    expect(res.statusCode).toBe(413)
    expect(res.json()).toEqual({ error: 'image_too_large', pose: 'front' })
  })

  it('422 face_check_failed with the code; nothing stored', async () => {
    const u = await profileWithPhoto()
    engineReturns([face()], [], [face({ yaw: -0.5 })])
    const res = await submit()
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({ error: 'face_check_failed', code: 'no_face', pose: 'left' })
    expect(await attempts(u.id)).toHaveLength(0)

    engineReturns([face({ yaw: 0 })], [face({ yaw: 0.5 })], [face({ yaw: 0.6 })])
    const same = await submit()
    expect(same.json()).toEqual({ error: 'face_check_failed', code: 'same_side' })
  })

  it('passes a clear match: clears the requirement, verifies, stores selfies (data: prefix accepted)', async () => {
    const u = await profileWithPhoto()
    engineReturns(...goodSelfieFaces(), [face({ deg: 5 })])
    const res = await submit({ front: `data:image/jpeg;base64,${img}`, left: img, right: img })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'passed' })
    const row = await userRow(u.id)
    expect(row.face_verification_required_at).toBeNull()
    expect(row.face_verified_at).toBeTruthy()
    const [a] = await attempts(u.id)
    expect(a).toMatchObject({ status: 'passed', source: 'admin', error: null })
    expect(a.profile_match).toBeCloseTo(Math.cos((5 * Math.PI) / 180), 4)
    for (const p of [a.front_path, a.left_path, a.right_path]) expect(existsSync(selfieFile(p))).toBe(true)
    // Gate lifted.
    expect((await app.inject({ method: 'GET', url: '/discovery', headers: AUTH })).statusCode).not.toBe(403)
  })

  it('weak match → review; the user stays blocked', async () => {
    const u = await profileWithPhoto()
    engineReturns(...goodSelfieFaces(), [face({ deg: 80 })])
    const res = await submit()
    expect(res.json()).toEqual({ status: 'review' })
    expect((await userRow(u.id)).face_verification_required_at).toBeTruthy()
    expect((await status()).json()).toMatchObject({ state: 'review' })
  })

  it('clear mismatch → photo_required: profile paused, photos removed, selfie kept; a matching new photo passes', async () => {
    const u = await profileWithPhoto()
    engineReturns(...goodSelfieFaces(), [face({ deg: 95 })])
    const res = await submit()
    expect(res.json()).toEqual({ status: 'photo_required' })
    const [a] = await attempts(u.id)
    expect(a).toMatchObject({ status: 'pending_photos', source: 'admin', error: 'profile_mismatch', decided_at: null })
    expect(a.ref_embedding).toHaveLength(512)
    const [row] = await sql`select paused_at from users where id = ${u.id}`
    expect(row.paused_at).toBeTruthy()
    expect(await sql`select id from user_photos where user_id = ${u.id}`).toHaveLength(0)
    // The paused screen can ask why.
    const st = await status()
    expect(st.statusCode).toBe(200)
    expect(st.json()).toMatchObject({ required: true, photoMismatch: true })

    // New photo (the upload lifts the pause), then the kept selfie is compared again.
    await sql`update users set paused_at = null where id = ${u.id}`
    const p = await createPhoto(u.id, 0)
    await seedPhotoFile(u.id, p.id)
    expect((await status()).json()).toMatchObject({ required: true, state: 'review', photoMismatch: false })
    engineReturns([face({ deg: 5 })])
    expect(await evaluateSignupVerification(u.id)).toBe('passed')
    const after = await userRow(u.id)
    expect(after.face_verification_required_at).toBeNull()
    expect(after.face_verified_at).toBeTruthy()
    expect((await status()).json()).toMatchObject({ required: false, photoMismatch: false })
  })

  it('photo_required, then another person again → paused again; requirement lifted by an admin → nothing to evaluate', async () => {
    const u = await profileWithPhoto()
    engineReturns(...goodSelfieFaces(), [face({ deg: 95 })])
    await submit()
    await sql`update users set paused_at = null where id = ${u.id}`
    const p = await createPhoto(u.id, 0)
    await seedPhotoFile(u.id, p.id)
    engineReturns([face({ deg: 100 })])
    expect(await evaluateSignupVerification(u.id)).toBe('photo_required')
    expect((await sql`select paused_at from users where id = ${u.id}`)[0].paused_at).toBeTruthy()
    expect(await sql`select id from user_photos where user_id = ${u.id}`).toHaveLength(0)
    expect((await attempts(u.id))).toHaveLength(1)

    await sql`update users set paused_at = null, face_verification_required_at = null where id = ${u.id}`
    const p2 = await createPhoto(u.id, 0)
    await seedPhotoFile(u.id, p2.id)
    expect(await evaluateSignupVerification(u.id)).toBeNull()
  })

  it('a mismatch from inconsistent selfies proves nothing → review', async () => {
    await profileWithPhoto()
    engineReturns(...goodSelfieFaces({ front: 0, left: 20, right: 85 }), [face({ deg: 95 })])
    expect((await submit()).json()).toEqual({ status: 'review' })
  })

  it('engine unavailable → review with engine_unavailable (no analysis)', async () => {
    const u = await profileWithPhoto()
    vi.mocked(faceEngineAvailable).mockReturnValue(false)
    const res = await submit()
    expect(res.json()).toEqual({ status: 'review' })
    expect(analyzeFaces).not.toHaveBeenCalled()
    expect((await attempts(u.id))[0]).toMatchObject({ status: 'review', error: 'engine_unavailable' })
  })

  it('engine throwing → review with engine_error', async () => {
    const u = await profileWithPhoto()
    vi.mocked(analyzeFaces).mockRejectedValueOnce(new Error('boom'))
    const res = await submit()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'review' })
    expect((await attempts(u.id))[0]).toMatchObject({ status: 'review', error: 'engine_error' })
  })

  it('no profile photo with a face → review no_profile_face', async () => {
    const u = await profileWithPhoto()
    engineReturns(...goodSelfieFaces(), [])
    expect((await submit()).json()).toEqual({ status: 'review' })
    expect((await attempts(u.id))[0]).toMatchObject({ error: 'no_profile_face', profile_match: null })
  })
})

describe('signup step', () => {
  async function signupUser() {
    const u = await createUser({ age: 0 })
    authAs(u)
    return u
  }

  it('captures the selfie as the reference (pending_photos), never blocks', async () => {
    const u = await signupUser()
    engineReturns(...goodFrontFace())
    const res = await submitFront()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'captured' })
    const [a] = await attempts(u.id)
    expect(a).toMatchObject({ status: 'pending_photos', source: 'signup', error: null, profile_match: null })
    expect(a.ref_embedding).toHaveLength(512)
    expect(a.ref_embedding[0]).toBeCloseTo(1, 5)
    expect((await userRow(u.id)).face_verification_required_at).toBeNull()
    expect(analyzeFaces).toHaveBeenCalledTimes(1)
    // One selfie: only the front file, no side scores.
    expect(a).toMatchObject({ left_path: null, right_path: null, yaw_left: null, yaw_right: null, self_consistency: null })
    expect(existsSync(selfieFile(a.front_path))).toBe(true)
  })

  it('a re-submit while pending replaces the previous attempt and its files', async () => {
    const u = await signupUser()
    engineReturns(...goodFrontFace())
    await submitFront()
    const [first] = await attempts(u.id)
    engineReturns(...goodFrontFace())
    expect((await submitFront()).json()).toEqual({ status: 'captured' })
    const rows = await attempts(u.id)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).not.toBe(first.id)
    expect(existsSync(selfieFile(first.front_path))).toBe(false)
    expect(existsSync(selfieFile(rows[0].front_path))).toBe(true)
  })

  it('side shots an older app still sends are ignored', async () => {
    const u = await signupUser()
    engineReturns(...goodFrontFace())
    expect((await submit({ front: img, left: 'not base64!!', right: img })).json()).toEqual({ status: 'captured' })
    expect(analyzeFaces).toHaveBeenCalledTimes(1)
    expect((await attempts(u.id))[0]).toMatchObject({ status: 'pending_photos', error: null, left_path: null, right_path: null })
  })

  it('400 invalid_image without a front selfie', async () => {
    await signupUser()
    const res = await submit({ left: img, right: img })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_image', pose: 'front' })
  })

  it('validation 422 codes apply to signup too', async () => {
    await signupUser()
    engineReturns([face({ yaw: 0.4 })])
    expect((await submitFront()).json()).toEqual({ error: 'face_check_failed', code: 'not_frontal', pose: 'front' })
  })

  it('409 not_required once a signup attempt is in review, or with the setting off', async () => {
    const u = await signupUser()
    await insertRow('face_verifications', { user_id: u.id, status: 'review', source: 'signup' })
    expect((await submitFront()).json()).toEqual({ error: 'not_required' })
    await sql`delete from face_verifications`
    await sql`update moderation_config set face_verify_signup = false`
    expect((await submitFront()).json()).toEqual({ error: 'not_required' })
  })

  it('engine unavailable at capture → captured; evaluation later sends it to review', async () => {
    const u = await signupUser()
    vi.mocked(faceEngineAvailable).mockReturnValue(false)
    expect((await submitFront()).json()).toEqual({ status: 'captured' })
    expect(await evaluateSignupVerification(u.id)).toBe('review')
    expect((await attempts(u.id))[0]).toMatchObject({ status: 'review', error: 'engine_unavailable' })
    expect((await userRow(u.id)).face_verification_required_at).toBeNull()
  })

  describe('evaluation after photos', () => {
    async function captured() {
      const u = await signupUser()
      engineReturns(...goodFrontFace())
      await submitFront()
      return u
    }
    async function addPhoto(userId: string, position: number) {
      const p = await createPhoto(userId, position)
      await seedPhotoFile(userId, p.id)
      return p
    }

    it('clear match → passed, user verified', async () => {
      const u = await captured()
      await addPhoto(u.id, 0)
      engineReturns([face({ deg: 10 })])
      expect(await evaluateSignupVerification(u.id)).toBe('passed')
      expect((await attempts(u.id))[0].profile_match).toBeCloseTo(Math.cos((10 * Math.PI) / 180), 4)
      expect((await userRow(u.id)).face_verified_at).toBeTruthy()
      // Once passed, nothing more to evaluate.
      expect(await evaluateSignupVerification(u.id)).toBeNull()
    })

    it('weak match → review (not blocking); a better photo later re-evaluates to passed', async () => {
      const u = await captured()
      await addPhoto(u.id, 0)
      engineReturns([face({ deg: 80 })])
      expect(await evaluateSignupVerification(u.id)).toBe('review')
      expect((await userRow(u.id)).face_verification_required_at).toBeNull()
      await addPhoto(u.id, 1)
      engineReturns([face({ deg: 80 })], [face({ deg: 5 })])
      expect(await evaluateSignupVerification(u.id)).toBe('passed')
    })

    it('clear mismatch → photo_required: paused + photos removed, not blocked by the selfie gate; a new own photo passes', async () => {
      const u = await captured()
      await addPhoto(u.id, 0)
      engineReturns([face({ deg: 95 })])
      expect(await evaluateSignupVerification(u.id)).toBe('photo_required')
      const [a] = await attempts(u.id)
      expect(a).toMatchObject({ status: 'pending_photos', error: 'profile_mismatch', decided_at: null })
      expect(a.ref_embedding).toHaveLength(512)
      expect((await userRow(u.id)).face_verification_required_at).toBeNull()
      expect((await sql`select paused_at from users where id = ${u.id}`)[0].paused_at).toBeTruthy()
      expect(await sql`select id from user_photos where user_id = ${u.id}`).toHaveLength(0)
      expect((await status()).json()).toMatchObject({ required: false, photoMismatch: true })

      await sql`update users set paused_at = null where id = ${u.id}`
      await addPhoto(u.id, 0)
      engineReturns([face({ deg: 5 })])
      expect(await evaluateSignupVerification(u.id)).toBe('passed')
      expect((await userRow(u.id)).face_verified_at).toBeTruthy()
      expect((await status()).json()).toMatchObject({ photoMismatch: false })
    })

    it('one matching photo among mismatching ones is enough', async () => {
      const u = await captured()
      await addPhoto(u.id, 0)
      await addPhoto(u.id, 1)
      engineReturns([face({ deg: 95 })], [face({ deg: 5 })])
      expect(await evaluateSignupVerification(u.id)).toBe('passed')
    })

    it('no face in the photos → review no_profile_face', async () => {
      const u = await captured()
      await addPhoto(u.id, 0)
      engineReturns([])
      expect(await evaluateSignupVerification(u.id)).toBe('review')
      expect((await attempts(u.id))[0]).toMatchObject({ error: 'no_profile_face' })
    })

    it('self_inconsistent stays in review even with a good match, and is not re-evaluated', async () => {
      // Only three-selfie attempts from before the single selfie carry this.
      const u = await captured()
      await sql`update face_verifications set error = 'self_inconsistent', self_consistency = 0.05 where user_id = ${u.id}`
      await addPhoto(u.id, 0)
      engineReturns([face({ deg: 0 })])
      expect(await evaluateSignupVerification(u.id)).toBe('review')
      expect(await evaluateSignupVerification(u.id)).toBeNull()
    })

    it('an admin-decided attempt is never re-evaluated', async () => {
      const u = await captured()
      await sql`update face_verifications set status = 'review', decided_at = now()`
      expect(await evaluateSignupVerification(u.id)).toBeNull()
    })

    it('photo confirm triggers the evaluation in the background', async () => {
      const u = await captured()
      const photoId = randomUUID()
      await seedPhotoFile(u.id, photoId, await import('sharp').then((s) =>
        s.default({ create: { width: 50, height: 50, channels: 3, background: '#fff' } }).jpeg().toBuffer()))
      engineReturns([face({ deg: 3 })])
      const res = await app.inject({ method: 'POST', url: '/profile/me/photos/confirm', headers: AUTH, payload: { photoId } })
      expect(res.statusCode).toBe(200)
      await settleMessageWork()
      expect((await attempts(u.id))[0].status).toBe('passed')
    })
  })

  it('a user with no attempt: evaluation does nothing', async () => {
    const u = await createUser()
    expect(await evaluateSignupVerification(u.id)).toBeNull()
    expect(emb(0)).toHaveLength(512)
  })
})

describe('verified badge', () => {
  /** A finished user with one photo, verified after it was uploaded. */
  async function verifiedUser(overrides: Record<string, unknown> = {}) {
    const u = await createUser(overrides)
    const p = await createPhoto(u.id, 0)
    await sql`update users set face_verified_at = now() where id = ${u.id}`
    return { u, p }
  }
  const me = async () => (await app.inject({ method: 'GET', url: '/profile/me', headers: AUTH })).json()

  it('isFaceVerified: needs a pass and a photo from before it', async () => {
    const { u, p } = await verifiedUser()
    expect(await isFaceVerified(u.id)).toBe(true)
    // Every photo from then replaced (a replace inserts a new row) → no badge.
    await sql`delete from user_photos where id = ${p.id}`
    await createPhoto(u.id, 0, { created_at: new Date(Date.now() + 60_000) })
    expect(await isFaceVerified(u.id)).toBe(false)
    // One old photo kept next to newer ones is enough.
    const { u: two } = await verifiedUser()
    await createPhoto(two.id, 1, { created_at: new Date(Date.now() + 60_000) })
    expect(await isFaceVerified(two.id)).toBe(true)
    // Never verified / unknown user.
    const plain = await createUser()
    await createPhoto(plain.id, 0)
    expect(await isFaceVerified(plain.id)).toBe(false)
    expect(await isFaceVerified(randomUUID())).toBe(false)
  })

  it('/profile/me, /auth/me and the status carry the own state: verified → none once the photos are replaced', async () => {
    const { u, p } = await verifiedUser()
    authAs(u)
    expect((await me()).faceVerification).toBe('verified')
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: AUTH })).json().user.faceVerification).toBe('verified')
    expect((await status()).json()).toMatchObject({ required: false, verified: true })

    await sql`delete from user_photos where id = ${p.id}`
    await createPhoto(u.id, 0, { created_at: new Date(Date.now() + 60_000) })
    expect((await me()).faceVerification).toBe('none')
    expect((await status()).json()).toMatchObject({ verified: false, verifiedAt: expect.any(String) })
  })

  it("/profile/me: 'none' by default, 'review' while an attempt of any source waits for an admin", async () => {
    const u = await createUser()
    await createPhoto(u.id, 0)
    authAs(u)
    expect((await me()).faceVerification).toBe('none')
    const r = await insertRow('face_verifications', { user_id: u.id, status: 'review', source: 'signup' })
    expect((await me()).faceVerification).toBe('review')
    await sql`update face_verifications set decided_at = now(), status = 'rejected' where id = ${r.id}`
    expect((await me()).faceVerification).toBe('none')
    await insertRow('face_verifications', { user_id: u.id, status: 'pending_photos', source: 'self' })
    expect((await me()).faceVerification).toBe('none')
  })

  it('PUT /profile/me keeps the state in its response', async () => {
    const { u } = await verifiedUser()
    authAs(u)
    const res = await app.inject({ method: 'PUT', url: '/profile/me', headers: AUTH, payload: { is_active: true } })
    expect(res.statusCode).toBe(200)
    expect(res.json().faceVerification).toBe('verified')
    expect(res.json()).not.toHaveProperty('face_badge')
  })

  it('other users see `verified` on discovery, likes, matches and message requests; it drops with the photos', async () => {
    const viewer = await createUser({ gender: 'woman', looking_for: 'men' })
    await createPhoto(viewer.id, 0)
    const mk = async (name: string, verified: boolean) => {
      const u = await createUser({ name, gender: 'man', looking_for: 'women' })
      const p = await createPhoto(u.id, 0)
      if (verified) await sql`update users set face_verified_at = now() where id = ${u.id}`
      return { ...u, photoId: p.id as string }
    }
    const dv = await mk('DiscVerified', true)
    const dn = await mk('DiscPlain', false)
    const mv = await mk('MatchVerified', true)
    const mn = await mk('MatchPlain', false)
    const rv = await mk('ReqVerified', true)
    const rn = await mk('ReqPlain', false)
    const lv = await mk('LikeVerified', true)
    const ln = await mk('LikePlain', false)
    for (const l of [lv, ln]) await insertRow('swipes', { swiper_id: l.id, swiped_id: viewer.id, direction: 'like' })
    for (const m of [mv, mn]) await insertRow('matches', { user1_id: viewer.id, user2_id: m.id })
    for (const r of [rv, rn]) await insertRow('message_requests', { sender_id: r.id, recipient_id: viewer.id, body: 'hi' })
    authAs(viewer)

    const read = async () => {
      const [disc, likes, matches, requests] = await Promise.all(
        ['/discovery', '/likes', '/matches', '/requests'].map((url) => app.inject({ method: 'GET', url, headers: AUTH })))
      for (const r of [disc, likes, matches, requests]) expect(r.statusCode, r.body).toBe(200)
      const flags = (list: any[]) => Object.fromEntries(list.map((x) => [x.name, x.verified]))
      return {
        disc: flags(disc.json().profiles),
        likes: flags(likes.json().visible),
        locked: likes.json().locked as any[],
        matches: flags(matches.json().matches.map((m: any) => m.user)),
        requests: flags(requests.json().requests.map((r: any) => r.user)),
      }
    }
    let got = await read()
    expect(got.disc).toMatchObject({ DiscVerified: true, DiscPlain: false })
    expect(got.matches).toEqual({ MatchVerified: true, MatchPlain: false })
    expect(got.requests).toEqual({ ReqVerified: true, ReqPlain: false })
    // Her likes: one revealed liker at most, the rest are locked tiles without identity.
    for (const [name, v] of Object.entries(got.likes)) expect(v).toBe(name === 'LikeVerified')
    for (const tile of got.locked) expect(tile).not.toHaveProperty('verified')

    // Every verified profile swaps its photo for a new one → no badge anywhere.
    for (const u of [dv, mv, rv, lv]) {
      await sql`delete from user_photos where id = ${u.photoId}`
      await createPhoto(u.id, 0, { created_at: new Date(Date.now() + 60_000) })
    }
    got = await read()
    expect(got.disc).toMatchObject({ DiscVerified: false, DiscPlain: false })
    expect(got.matches).toEqual({ MatchVerified: false, MatchPlain: false })
    expect(got.requests).toEqual({ ReqVerified: false, ReqPlain: false })
    for (const v of Object.values(got.likes)) expect(v).toBe(false)
  })

  it('likes: a man sees `verified` on each visible liker', async () => {
    const viewer = await createUser({ gender: 'man', looking_for: 'women' })
    const { u: a } = await verifiedUser({ name: 'A', gender: 'woman', looking_for: 'men' })
    const b = await createUser({ name: 'B', gender: 'woman', looking_for: 'men' })
    await createPhoto(b.id, 0)
    for (const l of [a, b]) await insertRow('swipes', { swiper_id: l.id, swiped_id: viewer.id, direction: 'like' })
    authAs(viewer)
    const res = await app.inject({ method: 'GET', url: '/likes', headers: AUTH })
    const byName = Object.fromEntries(res.json().visible.map((l: any) => [l.name, l.verified]))
    expect(byName).toEqual({ A: true, B: false })
  })
})

describe('POST /face-verification (voluntary, source self)', () => {
  /** A finished, unverified user with one photo and no requirement. */
  const plainUser = () => profileWithPhoto({ face_verification_required_at: null })
  const me = async () => (await app.inject({ method: 'GET', url: '/profile/me', headers: AUTH })).json()

  it('clear match → passed: verified, never required', async () => {
    const u = await plainUser()
    engineReturns(...goodFrontFace(), [face({ deg: 5 })])
    const res = await submitFront()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'passed' })
    expect((await attempts(u.id))[0]).toMatchObject({ status: 'passed', source: 'self', error: null })
    const row = await userRow(u.id)
    expect(row.face_verified_at).toBeTruthy()
    expect(row.face_verification_required_at).toBeNull()
    expect((await me()).faceVerification).toBe('verified')
    expect((await status()).json()).toMatchObject({ required: false, state: 'none', verified: true })
    // Verified now → nothing more to do.
    const again = await submitFront()
    expect(again.statusCode).toBe(409)
    expect(again.json()).toEqual({ error: 'not_required' })
  })

  it('weak match → review: not blocked, state review, a second submit is 409 already_in_review', async () => {
    const u = await plainUser()
    engineReturns(...goodFrontFace(), [face({ deg: 80 })])
    expect((await submitFront()).json()).toEqual({ status: 'review' })
    expect((await attempts(u.id))[0]).toMatchObject({ status: 'review', source: 'self', decided_at: null })
    expect((await userRow(u.id)).face_verification_required_at).toBeNull()
    expect((await app.inject({ method: 'GET', url: '/discovery', headers: AUTH })).statusCode).toBe(200)
    expect((await me()).faceVerification).toBe('review')
    expect((await status()).json()).toMatchObject({ required: false, state: 'none', verified: false })

    const again = await submitFront()
    expect(again.statusCode).toBe(409)
    expect(again.json()).toEqual({ error: 'already_in_review' })
    expect(await attempts(u.id)).toHaveLength(1)
  })

  it('409 already_in_review also for an undecided signup review', async () => {
    const u = await plainUser()
    await insertRow('face_verifications', { user_id: u.id, status: 'review', source: 'signup' })
    expect((await submitFront()).json()).toEqual({ error: 'already_in_review' })
  })

  it('verified before, every photo from then replaced → can verify again', async () => {
    const u = await plainUser()
    await sql`update users set face_verified_at = now() - interval '1 day' where id = ${u.id}`
    engineReturns(...goodFrontFace(), [face({ deg: 5 })])
    expect((await submitFront()).json()).toEqual({ status: 'passed' })
    expect((await me()).faceVerification).toBe('verified')
  })

  it('clear mismatch → photo_required: paused + photos removed; the new own photo is compared with the kept selfie', async () => {
    const u = await plainUser()
    engineReturns(...goodFrontFace(), [face({ deg: 95 })])
    expect((await submitFront()).json()).toEqual({ status: 'photo_required' })
    const [a] = await attempts(u.id)
    expect(a).toMatchObject({ status: 'pending_photos', source: 'self', error: 'profile_mismatch', decided_at: null })
    expect(a.ref_embedding).toHaveLength(512)
    expect((await sql`select paused_at from users where id = ${u.id}`)[0].paused_at).toBeTruthy()
    expect(await sql`select id from user_photos where user_id = ${u.id}`).toHaveLength(0)
    expect((await userRow(u.id)).face_verification_required_at).toBeNull()
    expect((await status()).json()).toMatchObject({ required: false, photoMismatch: true, verified: false })

    await sql`update users set paused_at = null where id = ${u.id}`
    const p = await createPhoto(u.id, 0)
    await seedPhotoFile(u.id, p.id)
    engineReturns([face({ deg: 5 })])
    expect(await evaluateSignupVerification(u.id)).toBe('passed')
    const row = await userRow(u.id)
    expect(row.face_verified_at).toBeTruthy()
    expect(row.face_verification_required_at).toBeNull()
    expect((await attempts(u.id))[0]).toMatchObject({ status: 'passed', source: 'self' })
    expect((await me()).faceVerification).toBe('verified')
  })

  it('engine unavailable → review (source self), not blocked', async () => {
    const u = await plainUser()
    vi.mocked(faceEngineAvailable).mockReturnValue(false)
    expect((await submitFront()).json()).toEqual({ status: 'review' })
    expect((await attempts(u.id))[0]).toMatchObject({ status: 'review', source: 'self', error: 'engine_unavailable' })
    expect((await userRow(u.id)).face_verification_required_at).toBeNull()
  })

  it('an unfinished signup with the setting off is still not_required', async () => {
    authAs(await createUser({ age: 0 }))
    await sql`update moderation_config set face_verify_signup = false`
    expect((await submitFront()).json()).toEqual({ error: 'not_required' })
  })
})
