import { sql } from '../db.js'
import { isStandby } from '../appMode.js'
import {
  notifyUserPauseReminder, notifyUserWinback, type NotifyUser, type DeliverOptions,
} from '../notify/userNotify.js'

// Reminders that bring members back.
//
//  Paused accounts (any gender): the profile is hidden until a new photo is
//  uploaded, and almost nobody does it after the first notice. They get a
//  reminder a day after the pause and a second one two days later.
//
//  Women who have been away: a reminder on day 3 and one on day 7, only when
//  something is waiting for them — unread messages, or matches they never
//  wrote to. Nothing is sent to someone with nothing to come back to.
//
// Each reminder is claimed in retention_notifications before it is sent, so a
// restart or an overlapping run cannot send it twice.

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Sent only in the evening, when members are most active (Tehran time). */
export const SEND_FROM_HOUR = 18
export const SEND_UNTIL_HOUR = 22
const TEHRAN_OFFSET_MIN = 210

export const PAUSE_FIRST_AFTER_MS = DAY
export const PAUSE_SECOND_AFTER_MS = 3 * DAY
/** The second pause reminder comes at least this long after the first. */
export const PAUSE_REMINDER_GAP_MS = 2 * DAY
export const WINBACK_FIRST_AFTER_MS = 3 * DAY
export const WINBACK_SECOND_AFTER_MS = 7 * DAY
/** Someone away longer than this is left alone. */
export const WINBACK_MAX_AWAY_MS = 90 * DAY
const BATCH = 300

export type RetentionKind = 'pause_d1' | 'pause_d3' | 'winback_d3' | 'winback_d7'
type Channel = 'push' | 'bot' | 'none' | 'failed'

export function isSendWindow(now: Date): boolean {
  const minutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + TEHRAN_OFFSET_MIN) % (24 * 60)
  const hour = Math.floor(minutes / 60)
  return hour >= SEND_FROM_HOUR && hour < SEND_UNTIL_HOUR
}

/** On only when RETENTION_NOTIFY_ENABLED=true: the first run messages everyone
 *  already paused or away, so it is switched on deliberately, not by a deploy. */
export function isRetentionNotifyEnabled(): boolean {
  return process.env.RETENTION_NOTIFY_ENABLED === 'true'
}

export interface RetentionResult {
  skipped?: 'disabled' | 'standby' | 'outside_window'
  sent: Record<RetentionKind, number>
  /** Claimed but not delivered: nobody to reach, or the send failed. */
  undelivered: number
}

type Recipient = NotifyUser & { bot_status: string | null }

/** Claim, send, record. Returns the channel, or null when another run got there first. */
async function sendOnce(
  u: Recipient,
  kind: RetentionKind,
  /** Reminders of this kind sent after this moment count as already done. */
  since: Date,
  now: Date,
  send: (opts: DeliverOptions) => Promise<'push' | 'bot' | 'none'>,
): Promise<Channel | null> {
  const [claim] = await sql<{ id: number }[]>`
    insert into retention_notifications (user_id, kind, channel, sent_at)
    select ${u.id}, ${kind}, 'pending', ${now}
    where not exists (
      select 1 from retention_notifications r
      where r.user_id = ${u.id} and r.kind = ${kind} and r.sent_at > ${since})
    returning id`
  if (!claim) return null

  let channel: Channel
  try {
    // No bot DM to someone who blocked the bot or deleted their Telegram account.
    const botReachable = u.bot_status !== 'blocked' && u.bot_status !== 'deactivated'
    channel = await send({ allowBot: botReachable })
  } catch (err) {
    console.error(`[retention] ${kind} to ${u.id} failed:`, (err as Error)?.message ?? err)
    channel = 'failed'
  }
  await sql`update retention_notifications set channel = ${channel} where id = ${claim.id}`
    .catch((err) => console.error('[retention] record failed:', (err as Error)?.message ?? err))
  return channel
}

type PausedRow = Recipient & { paused_at: Date; sent: number; last_sent: Date | null }

async function runPauseReminders(now: Date, result: RetentionResult): Promise<void> {
  const rows = await sql<PausedRow[]>`
    select u.id, u.telegram_id, u.allows_write_to_pm, u.locale, u.bot_status, u.paused_at,
           r.sent, r.last_sent
    from users u
    cross join lateral (
      select count(*)::int as sent, max(sent_at) as last_sent
      from retention_notifications n
      where n.user_id = u.id and n.kind in ('pause_d1', 'pause_d3') and n.sent_at > u.paused_at
    ) r
    where u.paused_at is not null
      and u.paused_at <= ${new Date(now.getTime() - PAUSE_FIRST_AFTER_MS)}
      and not u.is_seed and u.age > 0
      and u.deleted_at is null and u.banned_at is null
      and (u.suspended_until is null or u.suspended_until <= ${now})
      and r.sent < 2
    order by u.paused_at desc
    limit ${BATCH}`

  for (const u of rows) {
    const pausedMs = new Date(u.paused_at).getTime()
    let kind: RetentionKind
    if (u.sent === 0) kind = 'pause_d1'
    else if (
      now.getTime() - pausedMs >= PAUSE_SECOND_AFTER_MS &&
      u.last_sent !== null && now.getTime() - new Date(u.last_sent).getTime() >= PAUSE_REMINDER_GAP_MS
    ) kind = 'pause_d3'
    else continue

    const channel = await sendOnce(u, kind, new Date(pausedMs), now, (opts) => notifyUserPauseReminder(u, opts))
    if (channel === 'push' || channel === 'bot') result.sent[kind] += 1
    else if (channel !== null) result.undelivered += 1
  }
}

type AwayRow = Recipient & { last_active: Date; unread: number; unanswered: number }

async function runWinback(now: Date, result: RetentionResult): Promise<void> {
  const rows = await sql<AwayRow[]>`
    select u.id, u.telegram_id, u.allows_write_to_pm, u.locale, u.bot_status, u.last_active,
           w.unread, w.unanswered
    from users u
    cross join lateral (
      select
        (select count(*)::int from messages g
           join matches m on m.id = g.match_id
           join users o on o.id = g.sender_id
          where (m.user1_id = u.id or m.user2_id = u.id)
            and g.sender_id <> u.id and g.read_at is null
            and o.deleted_at is null and o.banned_at is null and o.paused_at is null) as unread,
        (select count(*)::int from matches m
           join users o on o.id = case when m.user1_id = u.id then m.user2_id else m.user1_id end
          where (m.user1_id = u.id or m.user2_id = u.id)
            and o.deleted_at is null and o.banned_at is null and o.paused_at is null and not o.is_seed
            and not exists (select 1 from messages g where g.match_id = m.id and g.sender_id = u.id)) as unanswered
    ) w
    where u.gender = 'woman'
      and not u.is_seed and u.age > 0 and u.account_status = 'active'
      and u.deleted_at is null and u.banned_at is null and u.paused_at is null
      and (u.suspended_until is null or u.suspended_until <= ${now})
      and u.last_active <= ${new Date(now.getTime() - WINBACK_FIRST_AFTER_MS)}
      and u.last_active > ${new Date(now.getTime() - WINBACK_MAX_AWAY_MS)}
      and (w.unread > 0 or w.unanswered > 0)
    order by u.last_active desc
    limit ${BATCH}`

  for (const u of rows) {
    const awayMs = now.getTime() - new Date(u.last_active).getTime()
    const kind: RetentionKind = awayMs >= WINBACK_SECOND_AFTER_MS ? 'winback_d7' : 'winback_d3'
    const channel = await sendOnce(u, kind, new Date(u.last_active), now, (opts) =>
      notifyUserWinback(u, { unread: u.unread, unanswered: u.unanswered }, opts))
    if (channel === 'push' || channel === 'bot') result.sent[kind] += 1
    else if (channel !== null) result.undelivered += 1
  }
}

export async function runRetentionNotifyJob(now = new Date()): Promise<RetentionResult> {
  const result: RetentionResult = {
    sent: { pause_d1: 0, pause_d3: 0, winback_d3: 0, winback_d7: 0 },
    undelivered: 0,
  }
  if (!isRetentionNotifyEnabled()) return { ...result, skipped: 'disabled' }
  if (isStandby()) return { ...result, skipped: 'standby' }
  if (!isSendWindow(now)) return { ...result, skipped: 'outside_window' }
  await runPauseReminders(now, result)
  await runWinback(now, result)
  return result
}
