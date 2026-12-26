import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../src/auth.js', () => ({ verifyInitData: vi.fn() }))

import { verifyInitData } from '../src/auth.js'
import { buildApp } from '../src/server.js'
import { AUTH, authAs } from './helpers/auth.js'
import { resetDb, createUser, sql } from './helpers/db.js'

describe('POST /paywall-events', () => {
  let app: Awaited<ReturnType<typeof buildApp>>

  beforeEach(async () => {
    await resetDb()
    vi.mocked(verifyInitData).mockReset()
    app = await buildApp()
  })

  const post = (payload: unknown, headers: Record<string, string> = AUTH) =>
    app.inject({ method: 'POST', url: '/paywall-events', payload: payload as object, headers })
  const rows = () => sql`select * from paywall_events order by id`

  it('stores a signed-in member\'s events', async () => {
    const user = await createUser()
    authAs(user)
    const res = await post({
      platform: 'android',
      events: [
        { name: 'limit_view' },
        { name: 'paywall_view', source: 'swipe_limit' },
        { name: 'buy_tap', source: 'swipe_limit', detail: '7d' },
      ],
    })
    expect(res.statusCode).toBe(204)
    expect(await rows()).toMatchObject([
      { user_id: user.id, name: 'limit_view', source: null, detail: null, platform: 'android' },
      { user_id: user.id, name: 'paywall_view', source: 'swipe_limit', detail: null, platform: 'android' },
      { user_id: user.id, name: 'buy_tap', source: 'swipe_limit', detail: '7d', platform: 'android' },
    ])
  })

  it('drops unknown names and stores unknown codes as null', async () => {
    const user = await createUser()
    authAs(user)
    const res = await post({
      platform: 'ios',
      events: [{ name: 'made_up' }, { name: 'paywall_view', source: 'somewhere', detail: 'Some typed text!' }],
    })
    expect(res.statusCode).toBe(204)
    expect(await rows()).toMatchObject([{ name: 'paywall_view', source: null, detail: null, platform: null }])
  })

  it('rejects a malformed body', async () => {
    authAs(await createUser())
    expect((await post({ events: [] })).statusCode).toBe(400)
    expect((await post({ events: [{ source: 'chat' }] })).statusCode).toBe(400)
    expect((await post({ events: Array.from({ length: 21 }, () => ({ name: 'limit_view' })) })).statusCode).toBe(400)
    expect(await rows()).toHaveLength(0)
  })

  it('needs a signed-in member', async () => {
    const res = await post({ events: [{ name: 'limit_view' }] }, {})
    expect(res.statusCode).toBe(401)
    expect(await rows()).toHaveLength(0)
  })
})
