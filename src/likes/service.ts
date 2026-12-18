import { sql } from '../db.js'
import { isPremiumActive } from '../premium/service.js'
import { faceVerifiedSql } from '../faceVerify/badge.js'

export interface IncomingLiker {
  id: string
  name: string
  age: number | null
  bio: string | null
  location: string | null
  interests: string[]
  telegramId: number
  gender: string | null
  likedAt: string
  /** Active premium only — expiry is not exposed to other users. */
  premium: boolean
  /** Face-verified badge (faceVerify/badge.ts). */
  verified: boolean
}

const MAX_LIKERS = 100
/** A woman's queue: high enough that the locked count and the unlocked list are whole. */
const MAX_QUEUE = 500

type LikerRow = {
  id: string
  name: string
  age: number | null
  bio: string | null
  location: string | null
  interests: string[] | null
  telegram_id: number
  gender: string | null
  premium_until: string | null
  verified: boolean
  liked_at: string
}

function toLiker(r: LikerRow): IncomingLiker {
  return {
    id: r.id,
    name: r.name,
    age: r.age ?? null,
    bio: r.bio ?? null,
    location: r.location ?? null,
    interests: r.interests ?? [],
    telegramId: r.telegram_id,
    gender: r.gender ?? null,
    likedAt: r.liked_at,
    premium: isPremiumActive(r.premium_until ?? null),
    verified: r.verified === true,
  }
}

/**
 * Like-swipes aimed at `userId` whose swiper still qualifies as an incoming liker:
 * not deleted/banned/paused (nor a wiped, re-opened deleted account), not already swiped by me (either direction), not
 * blocked either way, not a matched partner (they belong in Matches, not Likes).
 * `swiperId` narrows to one pair. `realOnly` drops seed and photo-less likers (a
 * woman's queue: the same people her daily reveal can pick).
 */
function likerQuery(userId: string, swiperId: string | null, limit: number, realOnly = false) {
  return sql<LikerRow[]>`
    select u.id, u.name, u.age, u.bio, u.location, u.interests, u.telegram_id, u.gender,
           u.premium_until, ${faceVerifiedSql('u')} as verified, s.created_at as liked_at
    from swipes s
    join users u on u.id = s.swiper_id
    where s.swiped_id = ${userId}
      and s.direction = 'like'
      ${swiperId !== null ? sql`and s.swiper_id = ${swiperId}` : sql``}
      and u.deleted_at is null and u.banned_at is null and u.paused_at is null
      ${realOnly ? sql`and not coalesce(u.is_seed, false) and exists (select 1 from user_photos ph where ph.user_id = u.id)` : sql``}
      and (u.suspended_until is null or u.suspended_until <= now())
      -- A deleted account that reopens the app gets deleted_at cleared but keeps
      -- its wiped profile (blank name, age 0) — still gone as far as Likes goes.
      and u.age > 0 and btrim(u.name) <> ''
      and not exists (
        select 1 from swipes mine where mine.swiper_id = ${userId} and mine.swiped_id = s.swiper_id)
      and not exists (
        select 1 from blocks b
        where (b.blocker_id = ${userId} and b.blocked_id = s.swiper_id)
           or (b.blocker_id = s.swiper_id and b.blocked_id = ${userId}))
      and not exists (
        select 1 from matches m
        where (m.user1_id = ${userId} and m.user2_id = s.swiper_id)
           or (m.user1_id = s.swiper_id and m.user2_id = ${userId}))
    order by s.created_at desc
    limit ${limit}`
}

export async function getIncomingLikers(userId: string): Promise<IncomingLiker[]> {
  // One statement (was four reads: incoming likes, my swipes, blocks, matches).
  // The old reads ignored their errors and an incoming-read failure gave [] —
  // keep "never throws, empty on failure".
  try {
    const rows = await likerQuery(userId, null, MAX_LIKERS)
    return rows.map(toLiker) // newest first
  } catch (err) {
    console.error('getIncomingLikers failed', err)
    return []
  }
}

/** A woman's whole queue (newest first): everyone waiting for her answer, real
 *  profiles only. Throws on a read error. */
export async function getLikerQueue(userId: string): Promise<IncomingLiker[]> {
  return (await likerQuery(userId, null, MAX_QUEUE, true)).map(toLiker)
}

/**
 * One specific liker, with the same exclusions as getIncomingLikers but for this
 * pair only and without the newest-100 cap. Used for the daily reveal, whose pick
 * can be older than the capped list. Null when he no longer qualifies.
 * Throws on a read error (as before).
 */
export async function getIncomingLiker(userId: string, swiperId: string): Promise<IncomingLiker | null> {
  const [row] = await likerQuery(userId, swiperId, 1)
  return row ? toLiker(row) : null
}
