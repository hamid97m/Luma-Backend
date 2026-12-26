import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../src/notify/userNotify.js', () => ({
  notifyUserPauseReminder: vi.fn(),
  notifyUserWinback: vi.fn(),
}))

import { notifyUserPauseReminder, notifyUserWinback } from '../src/notify/userNotify.js'
import { runRetentionNotifyJob, isSendWindow } from '../src/jobs/retentionNotify.js'
import { resetDb, createUser, createMatch, insertRow, sql } from './helpers/db.js'

// 16:00 UTC = 19:30 in Tehran: inside the evening window.
const NOW = new Date('2026-12-26T16:00:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
const at = (ms: number) => new Date(NOW.getTime() + ms)

const log = () => sql`select user_id, kind, channel from retention_notifications order by id`
const pauseCalls = () => vi.mocked(notifyUserPauseReminder).mock.calls.map(([u]) => u.id)
const winbackCalls = () => vi.mocked(notifyUserWinback).mock.calls.map(([u, w]) => [u.id, w])

beforeEach(async () => {
  process.env.RETENTION_NOTIFY_ENABLED = 'true'
  await resetDb()
  vi.mocked(notifyUserPauseReminder).mockReset().mockResolvedValue('push')
  vi.mocked(notifyUserWinback).mockReset().mockResolvedValue('bot')
})
afterEach(() => { delete process.env.RETENTION_NOTIFY_ENABLED })

describe('isSendWindow', () => {
  it('is open from 18:00 to 22:00 Tehran time', () => {
    expect(isSendWindow(new Date('2026-12-26T14:29:00Z'))).toBe(false) // 17:59
    expect(isSendWindow(new Date('2026-12-26T14:30:00Z'))).toBe(true) // 18:00
    expect(isSendWindow(new Date('2026-12-26T18:29:00Z'))).toBe(true) // 21:59
    expect(isSendWindow(new Date('2026-12-26T18:30:00Z'))).toBe(false) // 22:00
  })
})

describe('pause reminders', () => {
  it('reminds a day after the pause and again on day 3, then stops', async () => {
    const u = await createUser({ paused_at: ago(25 * HOUR) })
    expect((await runRetentionNotifyJob(NOW)).sent).toMatchObject({ pause_d1: 1, pause_d3: 0 })
    // Later the same evening and the next day: nothing new yet.
    await runRetentionNotifyJob(at(HOUR))
    await runRetentionNotifyJob(at(DAY))
    expect(pauseCalls()).toEqual([u.id])
    // Two days after the first reminder (day 3 of the pause): the second one.
    expect((await runRetentionNotifyJob(at(2 * DAY))).sent).toMatchObject({ pause_d3: 1 })
    await runRetentionNotifyJob(at(5 * DAY))
    expect(pauseCalls()).toEqual([u.id, u.id])
    expect(await log()).toMatchObject([
      { user_id: u.id, kind: 'pause_d1', channel: 'push' },
      { user_id: u.id, kind: 'pause_d3', channel: 'push' },
    ])
  })

  it('leaves out fresh pauses, and banned, deleted, seed and unfinished accounts', async () => {
    await createUser({ paused_at: ago(5 * HOUR) })
    await createUser({ paused_at: ago(2 * DAY), banned_at: ago(DAY) })
    await createUser({ paused_at: ago(2 * DAY), deleted_at: ago(DAY) })
    await createUser({ paused_at: ago(2 * DAY), is_seed: true })
    await createUser({ paused_at: ago(2 * DAY), age: 0 })
    await createUser({})
    await runRetentionNotifyJob(NOW)
    expect(pauseCalls()).toEqual([])
  })

  it('starts over after a new pause', async () => {
    const u = await createUser({ paused_at: ago(2 * DAY) })
    await insertRow('retention_notifications', { user_id: u.id, kind: 'pause_d1', channel: 'push', sent_at: ago(10 * DAY) })
    await insertRow('retention_notifications', { user_id: u.id, kind: 'pause_d3', channel: 'push', sent_at: ago(8 * DAY) })
    await runRetentionNotifyJob(NOW)
    expect(pauseCalls()).toEqual([u.id])
  })

  it('does not fall back to the bot for someone who blocked it, and records a failed send', async () => {
    await createUser({ paused_at: ago(2 * DAY), bot_status: 'blocked' })
    vi.mocked(notifyUserPauseReminder).mockRejectedValueOnce(new Error('boom'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await runRetentionNotifyJob(NOW)
    expect(vi.mocked(notifyUserPauseReminder).mock.calls[0][1]).toEqual({ allowBot: false })
    expect(r.undelivered).toBe(1)
    expect(await log()).toMatchObject([{ kind: 'pause_d1', channel: 'failed' }])
    await runRetentionNotifyJob(at(HOUR))
    expect(pauseCalls()).toHaveLength(1)
  })
})

describe('winback for women', () => {
  const woman = (over: Record<string, unknown> = {}) =>
    createUser({ gender: 'woman', looking_for: 'men', last_active: ago(4 * DAY), ...over })
  /** A match with a man; `fromHim` unread messages from him, `fromHer` messages she sent. */
  async function matchWith(her: Record<string, any>, { fromHim = 0, fromHer = 0, man = {} as Record<string, unknown> } = {}) {
    const him = await createUser(man)
    const m = await createMatch(him.id, her.id)
    for (let i = 0; i < fromHim; i++) await insertRow('messages', { match_id: m.id, sender_id: him.id, body: 'hi' })
    for (let i = 0; i < fromHer; i++) await insertRow('messages', { match_id: m.id, sender_id: her.id, body: 'hey' })
    return him
  }

  it('tells a woman away for 3 days about her unread messages, then again on day 7', async () => {
    const her = await woman()
    await matchWith(her, { fromHim: 2, fromHer: 1 })
    expect((await runRetentionNotifyJob(NOW)).sent).toMatchObject({ winback_d3: 1 })
    expect(winbackCalls()).toEqual([[her.id, { unread: 2, unanswered: 0 }]])
    await runRetentionNotifyJob(at(DAY))
    expect(winbackCalls()).toHaveLength(1)
    expect((await runRetentionNotifyJob(at(3 * DAY))).sent).toMatchObject({ winback_d7: 1 })
    await runRetentionNotifyJob(at(10 * DAY))
    expect(winbackCalls()).toHaveLength(2)
    expect((await log()).map((r) => [r.kind, r.channel])).toEqual([['winback_d3', 'bot'], ['winback_d7', 'bot']])
  })

  it('counts matches she never wrote to when there is no unread message', async () => {
    const her = await woman()
    await matchWith(her)
    await matchWith(her)
    await matchWith(her, { fromHer: 1 }) // she already wrote to this one
    await runRetentionNotifyJob(NOW)
    expect(winbackCalls()).toEqual([[her.id, { unread: 0, unanswered: 2 }]])
  })

  it('sends nothing when nothing is waiting, or only gone people are', async () => {
    await woman()
    const her = await woman()
    await matchWith(her, { fromHim: 1, fromHer: 1, man: { banned_at: ago(DAY) } })
    await matchWith(her, { man: { is_seed: true } })
    await runRetentionNotifyJob(NOW)
    expect(winbackCalls()).toEqual([])
  })

  it('leaves out men, recently active, long gone, paused and banned women', async () => {
    const cases = [
      { gender: 'man', looking_for: 'women' },
      { last_active: ago(2 * DAY) },
      { last_active: ago(100 * DAY) },
      { paused_at: ago(30 * DAY) },
      { banned_at: ago(DAY) },
    ]
    for (const over of cases) await matchWith(await woman(over), { fromHim: 1 })
    await runRetentionNotifyJob(NOW)
    expect(winbackCalls()).toEqual([])
  })

  it('a woman already away a week gets one reminder, not two', async () => {
    const her = await woman({ last_active: ago(20 * DAY) })
    await matchWith(her, { fromHim: 1 })
    await runRetentionNotifyJob(NOW)
    await runRetentionNotifyJob(at(DAY))
    expect((await log()).map((r) => r.kind)).toEqual(['winback_d7'])
  })

  it('starts over once she has come back and left again', async () => {
    const her = await woman()
    await matchWith(her, { fromHim: 1 })
    await runRetentionNotifyJob(NOW)
    await sql`update users set last_active = ${at(DAY)} where id = ${her.id}`
    await runRetentionNotifyJob(at(5 * DAY))
    expect((await log()).map((r) => r.kind)).toEqual(['winback_d3', 'winback_d3'])
  })
})

describe('when it runs', () => {
  it('sends nothing outside the evening window or unless switched on', async () => {
    await createUser({ paused_at: ago(2 * DAY) })
    expect(await runRetentionNotifyJob(new Date('2026-12-26T08:00:00Z'))).toMatchObject({ skipped: 'outside_window' })
    delete process.env.RETENTION_NOTIFY_ENABLED
    expect(await runRetentionNotifyJob(NOW)).toMatchObject({ skipped: 'disabled' })
    expect(pauseCalls()).toEqual([])
  })
})
