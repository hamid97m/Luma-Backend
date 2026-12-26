import { sql } from '../db.js'
import { isPremiumEnabled, isPremiumActive } from './service.js'

// Every free user (any gender, any preference) gets a swipe allowance (likes
// AND passes) per 4-hour window — SWIPE_LIMIT_WOMEN for women, SWIPE_LIMIT for
// everyone else; the window starts at their first counted swipe
// and fully refills when it ends. Premium members and everyone while the
// premium toggle is off are unlimited. (Until 2026-12-20 only people seeking
// women were limited; women seeking men were exempt.)
export const SWIPE_LIMIT = 10
export const SWIPE_LIMIT_WOMEN = 30
// A new member's first day: most men hit 10 swipes in their first minutes,
// before any like or match, and 4 of 5 never came back (2026-12-25 data).
// The larger allowance lets them reach a first result before the limit.
export const SWIPE_LIMIT_FIRST_DAY = 30
export const FIRST_DAY_MS = 24 * 60 * 60 * 1000

/** The per-window allowance for this gender (gender is locked after signup);
 *  an account less than a day old gets the first-day allowance. */
export function swipeLimitFor(gender: string | null, createdAt?: string | Date | null, nowMs = Date.now()): number {
  if (createdAt && nowMs - new Date(createdAt).getTime() < FIRST_DAY_MS) return SWIPE_LIMIT_FIRST_DAY
  return gender === 'woman' ? SWIPE_LIMIT_WOMEN : SWIPE_LIMIT
}
export const SWIPE_WINDOW_MS = 4 * 60 * 60 * 1000

const SEEKS_WOMEN = ['women', 'both', 'everyone']

// The paying cohort for the CHAT gates (chatLimit / directChatLimit): anyone
// whose preference includes women. Keyed on looking_for, not gender: gender is
// self-declared, so exempting nonbinary let a free man lift the limit by
// switching gender while still seeing women.
export function seeksWomenCohort(gender: string | null, lookingFor: string | null): boolean {
  if (!gender) return false
  return SEEKS_WOMEN.includes(lookingFor ?? '')
}

// The swipe limit covers everyone with a profile.
export function swipeLimitApplies(gender: string | null, _lookingFor: string | null): boolean {
  return !!gender
}

export interface SwipeWindow {
  blocked: boolean
  resetAt: string
  /** Present when not blocked: window fields to persist for this swipe. */
  nextStartedAt?: string
  nextCount?: number
  remaining?: number
}

export function evaluateSwipeWindow(startedAt: string | null, count: number, nowMs = Date.now(), limit = SWIPE_LIMIT): SwipeWindow {
  const startMs = startedAt ? new Date(startedAt).getTime() : 0
  if (!startedAt || nowMs >= startMs + SWIPE_WINDOW_MS) {
    return {
      blocked: false,
      resetAt: new Date(nowMs + SWIPE_WINDOW_MS).toISOString(),
      nextStartedAt: new Date(nowMs).toISOString(),
      nextCount: 1,
      remaining: limit - 1,
    }
  }
  const resetAt = new Date(startMs + SWIPE_WINDOW_MS).toISOString()
  if (count >= limit) return { blocked: true, resetAt }
  return { blocked: false, resetAt, nextStartedAt: startedAt, nextCount: count + 1, remaining: limit - (count + 1) }
}

type WindowRow = {
  gender: string | null
  looking_for: string | null
  premium_until: string | null
  created_at: string | Date | null
  swipe_window_started_at: string | null
  swipe_window_count: number | null
  bonus_swipes: number | null
}

/** The limit's user row, or null when missing / unreadable (a read error —
 *  including a malformed id — fails open on purpose). */
async function readWindowRow(userId: string): Promise<WindowRow | null> {
  try {
    const [row] = await sql<WindowRow[]>`
      select gender, looking_for, premium_until, created_at, swipe_window_started_at, swipe_window_count, bonus_swipes
      from users where id = ${userId}`
    return row ?? null
  } catch {
    return null
  }
}

async function loadLimitedUser(userId: string, nowMs: number) {
  const me = await readWindowRow(userId)
  // Cheap cohort check first, db-error fails open.
  if (!me) return null
  if (!swipeLimitApplies(me.gender ?? null, me.looking_for ?? null)) return null
  if (!(await isPremiumEnabled())) return null
  if (isPremiumActive(me.premium_until ?? null, nowMs)) return null
  return me
}

export type SwipeLimitCheck =
  | { blocked: true; resetAt: string }
  | { blocked: false; swipeLimit: { remaining: number; resetAt: string } | null }

/**
 * Optimistic-concurrency write: only persists the new window state if
 * swipe_window_count still matches what we last read. Two parallel requests
 * reading the same count would otherwise both write count+1, letting a
 * scripted client overshoot the limit — the `.eq('swipe_window_count', ...)`
 * guard means only the first writer's update actually matches a row.
 * Returns 'ok' | 'lost' (0 rows matched — someone else won the race) |
 * 'dbError' (couldn't persist at all).
 */
async function guardedWindowUpdate(
  userId: string,
  expectedCount: number,
  w: SwipeWindow,
): Promise<'ok' | 'lost' | 'dbError'> {
  try {
    const rows = await sql`
      update users
      set swipe_window_started_at = ${w.nextStartedAt!}, swipe_window_count = ${w.nextCount!}
      where id = ${userId} and swipe_window_count = ${expectedCount}
      returning id`
    return rows.length === 0 ? 'lost' : 'ok'
  } catch {
    return 'dbError'
  }
}

/**
 * Optimistic-concurrency write: only persists the decrement if bonus_swipes
 * still matches what we last read, same guard pattern as
 * `guardedWindowUpdate` above.
 */
async function guardedBonusUpdate(userId: string, expectedBonus: number): Promise<'ok' | 'lost' | 'dbError'> {
  try {
    const rows = await sql`
      update users set bonus_swipes = ${expectedBonus - 1}
      where id = ${userId} and bonus_swipes = ${expectedBonus}
      returning id`
    return rows.length === 0 ? 'lost' : 'ok'
  } catch {
    return 'dbError'
  }
}

/**
 * A window-blocked user with bonus swipes available swipes successfully,
 * consuming one bonus swipe instead. Mirrors the window counter's
 * lost-race retry: one re-read, then fail open (not blocked, no limit
 * info) rather than blocking a legitimate swipe.
 */
async function consumeBonusOrBlock(userId: string, bonusSwipes: number, resetAt: string): Promise<SwipeLimitCheck> {
  if (bonusSwipes <= 0) return { blocked: true, resetAt }

  const first = await guardedBonusUpdate(userId, bonusSwipes)
  if (first === 'ok') return { blocked: false, swipeLimit: { remaining: bonusSwipes - 1, resetAt } }
  if (first === 'dbError') return { blocked: false, swipeLimit: null }

  // Lost the race — re-read once and retry against the fresh bonus count.
  const retryRow = await readWindowRow(userId)
  if (!retryRow) return { blocked: false, swipeLimit: null }

  const retryBonus = retryRow.bonus_swipes ?? 0
  if (retryBonus <= 0) return { blocked: true, resetAt }

  const second = await guardedBonusUpdate(userId, retryBonus)
  if (second === 'ok') return { blocked: false, swipeLimit: { remaining: retryBonus - 1, resetAt } }
  // Lost twice in a row — fail open, matching the window counter's
  // existing fail-open philosophy.
  return { blocked: false, swipeLimit: null }
}

/** Gate + counter for POST /swipes: blocks at the limit, otherwise counts this swipe. */
export async function checkAndCountSwipe(userId: string, nowMs = Date.now()): Promise<SwipeLimitCheck> {
  const me = await loadLimitedUser(userId, nowMs)
  if (!me) return { blocked: false, swipeLimit: null }

  const limit = swipeLimitFor(me.gender, me.created_at, nowMs)
  const w = evaluateSwipeWindow(me.swipe_window_started_at ?? null, me.swipe_window_count ?? 0, nowMs, limit)
  if (w.blocked) return consumeBonusOrBlock(userId, me.bonus_swipes ?? 0, w.resetAt)

  const first = await guardedWindowUpdate(userId, me.swipe_window_count ?? 0, w)
  if (first === 'ok') return { blocked: false, swipeLimit: { remaining: w.remaining!, resetAt: w.resetAt } }
  // Couldn't persist the counter at all — fail open without limit info
  // rather than showing the user a countdown we didn't actually record.
  if (first === 'dbError') return { blocked: false, swipeLimit: null }

  // Lost the race — a concurrent request updated the count first. Re-read
  // once and re-run the window evaluation against the fresh count.
  const retryRow = await readWindowRow(userId)
  if (!retryRow) return { blocked: false, swipeLimit: null }

  const retryW = evaluateSwipeWindow(retryRow.swipe_window_started_at ?? null, retryRow.swipe_window_count ?? 0, nowMs, limit)
  if (retryW.blocked) return consumeBonusOrBlock(userId, retryRow.bonus_swipes ?? 0, retryW.resetAt)

  const second = await guardedWindowUpdate(userId, retryRow.swipe_window_count ?? 0, retryW)
  if (second === 'ok') return { blocked: false, swipeLimit: { remaining: retryW.remaining!, resetAt: retryW.resetAt } }
  // Lost twice in a row — fail open, matching the module's existing
  // fail-open philosophy rather than blocking a legitimate swipe.
  return { blocked: false, swipeLimit: null }
}

/** Read-only status for GET /discovery (never counts). */
export async function getSwipeLimitStatus(
  userId: string, nowMs = Date.now(),
): Promise<{ limited: boolean; resetAt: string | null; limit?: number }> {
  const me = await loadLimitedUser(userId, nowMs)
  if (!me) return { limited: false, resetAt: null }
  // `limit` is what the limit screen quotes ("your N swipes").
  const limit = swipeLimitFor(me.gender, me.created_at, nowMs)
  const w = evaluateSwipeWindow(me.swipe_window_started_at ?? null, me.swipe_window_count ?? 0, nowMs, limit)
  if (!w.blocked) return { limited: false, resetAt: null, limit }
  if ((me.bonus_swipes ?? 0) > 0) return { limited: false, resetAt: null, limit }
  return { limited: true, resetAt: w.resetAt, limit }
}
