import { FastifyInstance } from 'fastify'
import { sql } from '../db.js'

const MAX_EVENTS = 20
/** limit_view: the swipe-limit screen was shown. paywall_view / paywall_close:
 *  the plans sheet opened / closed. buy_tap: the pay button was pressed
 *  (detail = plan length, e.g. `7d`). buy_cancel / buy_failed / buy_ok: how
 *  that attempt ended (buy_failed detail = a short code). */
const EVENT_NAMES = new Set([
  'limit_view', 'paywall_view', 'paywall_close', 'buy_tap', 'buy_cancel', 'buy_failed', 'buy_ok',
  // Android: the store app is missing or unreachable, so nothing can be bought.
  'store_missing',
])
/** What opened the sheet. */
const SOURCES = ['swipe_limit', 'chat', 'direct_chat', 'rewind', 'likes', 'profile', 'deeplink']
const PLATFORMS = ['telegram', 'web', 'android']
// This table must never hold user-typed content, so anything else is stored as null.
const DETAIL_RE = /^[a-z0-9_:.-]{1,32}$/

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const oneOf = (v: unknown, allowed: string[]): string | null =>
  typeof v === 'string' && allowed.includes(v) ? v : null

/** Signed-in members only (the auth hook applies). Best-effort: a failed
 *  insert is logged and still answers 204, so tracking never shows an error. */
export async function paywallEventsRoutes(app: FastifyInstance) {
  app.post('/paywall-events', { bodyLimit: 8 * 1024 }, async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: 'unauthorized' })
    const body = req.body
    if (!isObject(body) || !Array.isArray(body.events) || body.events.length < 1 || body.events.length > MAX_EVENTS) {
      return reply.status(400).send({ error: 'invalid_events' })
    }
    if (!body.events.every((e) => isObject(e) && typeof e.name === 'string')) {
      return reply.status(400).send({ error: 'invalid_events' })
    }
    const platform = oneOf(body.platform, PLATFORMS)
    const rows = (body.events as { name: string; source?: unknown; detail?: unknown }[])
      .filter((e) => EVENT_NAMES.has(e.name))
      .map((e) => ({
        user_id: req.userId!,
        name: e.name,
        source: oneOf(e.source, SOURCES),
        detail: typeof e.detail === 'string' && DETAIL_RE.test(e.detail) ? e.detail : null,
        platform,
      }))
    if (rows.length > 0) {
      try {
        await sql`insert into paywall_events ${sql(rows)}`
      } catch (err) {
        req.log.warn({ err }, 'paywall events insert failed')
      }
    }
    return reply.status(204).send()
  })
}
