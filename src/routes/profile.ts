import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { sql } from '../db.js'
import * as storage from '../storage.js'
import { icebreakerIndex } from '../icebreakers/catalog.js'
import { maybeQualifyReferral } from '../referrals/rewards.js'
import { isLocale } from '../i18n/index.js'
import { scheduleUserGeo } from '../geo/resolveCity.js'
import { schedulePhotoCheck } from '../moderation/photoAiCheck.js'
import { checkProfileTexts, isTextField, TEXT_FIELDS, type TextField } from '../moderation/profileTextCheck.js'
import { markActiveIfSignupComplete } from '../users/accountStatus.js'
import { recordDeletionReason } from '../users/deletionReasons.js'
import { onAccountDeleted } from '../asks/service.js'
import { faceBadgeStateSql, type FaceVerificationBadge } from '../faceVerify/badge.js'

type Photo = { id: string; url: string; position: number }

/** The user's photos in display order. A failed read counts as no photos
 *  (never fatal for this endpoint). */
async function listPhotos(userId: string): Promise<Photo[]> {
  try {
    return await sql<Photo[]>`
      select id, url, position from user_photos
      where user_id = ${userId}
      order by position asc`
  } catch {
    return []
  }
}

export async function getProfileWithPhotos(userId: string) {
  let user
  try {
    ;[user] = await sql`
      select id, name, age, gender, looking_for, bio, interests, location, icebreaker_prompt,
             icebreaker_answer, is_active, paused_at, locale, account_status, phone,
             face_verification_required_at, ${faceBadgeStateSql('users')} as face_badge
      from users where id = ${userId}`
  } catch {
    return null
  }
  if (!user) return null

  const photos = await listPhotos(userId)

  await markActiveIfSignupComplete(userId, user, photos.length)

  const setupComplete = user.age > 0

  const { face_verification_required_at: faceRequiredAt, face_badge: faceBadge, ...rest } = user
  return {
    ...rest, photos, setupComplete, paused: Boolean(user.paused_at),
    faceVerificationRequired: faceRequiredAt != null,
    // Own badge state: 'verified' (badge shown), 'review' (waiting for an
    // admin) or 'none' (the client offers "verify now").
    faceVerification: (faceBadge ?? 'none') as FaceVerificationBadge,
  }
}

export async function profileRoutes(app: FastifyInstance) {
  app.get('/profile/me', async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: 'unauthorized' })
    const profile = await getProfileWithPhotos(req.userId)
    if (!profile) return reply.status(404).send({ error: 'user_not_found' })
    return profile
  })

  app.put('/profile/me', async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: 'unauthorized' })

    const allowed = ['name', 'age', 'gender', 'looking_for', 'bio', 'interests', 'location', 'icebreaker_prompt', 'icebreaker_answer', 'is_active', 'locale'] as const
    const body = req.body as Record<string, unknown>
    const updates: Record<string, unknown> = {}
    for (const key of allowed) {
      if (key in body) updates[key] = body[key]
    }

    if (Object.keys(updates).length === 0) {
      return reply.status(400).send({ error: 'no_fields' })
    }

    // A name must be at least 2 chars and contain no digits — Latin (0-9),
    // Persian (۰-۹) or Arabic-Indic (٠-٩). Mirrors the client-side rule.
    if ('name' in updates) {
      const trimmed = typeof updates.name === 'string' ? updates.name.trim() : ''
      if (trimmed.length < 2 || /[0-9۰-۹٠-٩]/.test(trimmed)) {
        return reply.status(400).send({ error: 'invalid_name' })
      }
      updates.name = trimmed
    }

    // Age is required and must be a whole number in [18, 99].
    if ('age' in updates) {
      const age = Number(updates.age)
      if (!Number.isInteger(age) || age < 18 || age > 99) {
        return reply.status(400).send({ error: 'invalid_age' })
      }
      updates.age = age
    }

    // Gender is chosen once at signup; after that it's locked (switching it
    // would dodge the gender-based free-tier limits). Resending the same value
    // is fine. Admins can still change it from the admin panel.
    if ('gender' in updates) {
      let current
      try {
        ;[current] = await sql`select age, gender from users where id = ${req.userId}`
      } catch {
        current = undefined
      }
      if (current && current.age > 0 && updates.gender !== current.gender) {
        return reply.status(403).send({ error: 'gender_locked' })
      }
    }

    if ('locale' in updates && !isLocale(updates.locale)) {
      return reply.status(400).send({ error: 'invalid_locale' })
    }

    // Users pick from the catalog; only admins may set a custom prompt.
    if ('icebreaker_prompt' in updates) {
      const prompt = updates.icebreaker_prompt
      if (prompt !== null && (typeof prompt !== 'string' || icebreakerIndex(prompt) === null)) {
        return reply.status(400).send({ error: 'invalid_icebreaker' })
      }
    }

    if ('icebreaker_answer' in updates) {
      const answer = updates.icebreaker_answer
      if (answer !== null) {
        if (typeof answer !== 'string') return reply.status(400).send({ error: 'invalid_icebreaker' })
        const trimmed = answer.trim()
        if (trimmed.length > 140) return reply.status(400).send({ error: 'invalid_icebreaker' })
        updates.icebreaker_answer = trimmed || null
      }
    }

    // City is free text stored in `location`. Required when sent: 2–40 chars,
    // at least one letter, no digits. Mirrors frontend/src/utils/validateCity.ts.
    if ('location' in updates) {
      const raw = updates.location
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      const cityOk =
        trimmed.length >= 2 &&
        trimmed.length <= 40 &&
        !/[0-9۰-۹٠-٩]/.test(trimmed) &&
        /\p{L}/u.test(trimmed)
      if (!cityOk) return reply.status(400).send({ error: 'invalid_location' })
      updates.location = trimmed
      // Hidden discovery geo is re-resolved in the background after the save;
      // clear it now so the old city never outlives the new text.
      updates.geo_city = null
      updates.geo_country = null
    }

    // User-written text is reviewed (regex + DeepSeek) before anything is saved;
    // only values that actually change are checked.
    const textValues: Partial<Record<TextField, string>> = {}
    for (const f of TEXT_FIELDS) {
      const v = updates[f]
      if (typeof v === 'string' && v.trim()) textValues[f] = v
    }
    if (Object.keys(textValues).length) {
      let stored: Record<string, string | null> | undefined
      try {
        ;[stored] = await sql`select name, bio, icebreaker_answer from users where id = ${req.userId}`
      } catch {
        stored = undefined
      }
      for (const f of Object.keys(textValues) as TextField[]) {
        if (stored && (stored[f] ?? '').trim() === textValues[f]!.trim()) delete textValues[f]
      }
      const outcome = await checkProfileTexts(req.userId, textValues, req.log)
      if (!outcome.ok) return reply.status(outcome.status).send(outcome.body)
    }

    let user
    try {
      ;[user] = await sql`
        update users set ${sql({ ...updates, last_active: new Date().toISOString() })}
        where id = ${req.userId}
        returning id, name, age, gender, looking_for, bio, interests, location, icebreaker_prompt,
                  icebreaker_answer, is_active, locale, account_status,
                  ${faceBadgeStateSql('users')} as face_badge`
    } catch (err) {
      // e.g. an invalid enum value for gender/looking_for, or a null interests.
      req.log.warn({ err }, 'profile update failed')
      user = undefined
    }

    if (!user) return reply.status(500).send({ error: 'update_failed' })

    if ('location' in updates) scheduleUserGeo(req.userId, user.location, req.log)
    // Onboarding uploads the first photo before the profile (age) is saved,
    // and the check skips accounts whose sign-up is unfinished.
    if ('age' in updates || 'gender' in updates) schedulePhotoCheck(req.userId, req.log)

    const photos = await listPhotos(req.userId)

    await markActiveIfSignupComplete(req.userId, user, photos.length)
    await maybeQualifyReferral(req.userId)

    const { face_badge: faceBadge, ...saved } = user
    return {
      ...saved,
      photos,
      setupComplete: user.age > 0,
      faceVerification: (faceBadge ?? 'none') as FaceVerificationBadge,
    }
  })

  // Validates one text value without saving it (onboarding checks the name
  // at the name step, before the final profile save).
  app.post('/profile/me/check-text', async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: 'unauthorized' })

    const { field, text } = (req.body ?? {}) as { field?: unknown; text?: unknown }
    if (!isTextField(field) || typeof text !== 'string' || !text.trim() || text.length > 1000) {
      return reply.status(400).send({ error: 'invalid_text_check' })
    }
    const outcome = await checkProfileTexts(req.userId, { [field]: text }, req.log)
    if (!outcome.ok) return reply.status(outcome.status).send(outcome.body)
    return { ok: true }
  })

  // Recorded when the user answers the in-app requestWriteAccess() popup —
  // initData only refreshes on the next launch, so without this a mid-session
  // grant would stay invisible until the app is reopened.
  app.post('/profile/me/write-access', async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: 'unauthorized' })

    const { granted } = req.body as { granted?: boolean }
    if (typeof granted !== 'boolean') return reply.status(400).send({ error: 'invalid_granted' })

    try {
      await sql`update users set allows_write_to_pm = ${granted} where id = ${req.userId}`
    } catch {
      return reply.status(500).send({ error: 'update_failed' })
    }
    return { ok: true }
  })

  // Lightweight language switch for the Settings screen and the first-open
  // picker — no profile re-fetch, no last_active bump.
  app.patch('/profile/me/locale', async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: 'unauthorized' })

    const { locale } = (req.body ?? {}) as { locale?: unknown }
    if (!isLocale(locale)) return reply.status(400).send({ error: 'invalid_locale' })

    try {
      await sql`update users set locale = ${locale} where id = ${req.userId}`
    } catch {
      return reply.status(500).send({ error: 'update_failed' })
    }
    return { ok: true, locale }
  })

  // The optional `{ reason, note }` body must never fail the delete: in this
  // scope an empty or malformed JSON body parses to undefined instead of a 400.
  await app.register(async (scoped) => {
    scoped.removeContentTypeParser('application/json')
    scoped.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
      try {
        done(null, body ? JSON.parse(body as string) : undefined)
      } catch {
        done(null, undefined)
      }
    })
    scoped.delete('/profile/me', deleteMe)
  })

  async function deleteMe(req: FastifyRequest, reply: FastifyReply) {
    if (!req.userId) return reply.status(401).send({ error: 'unauthorized' })

    // A failed read was ignored (treated as no photos) — kept.
    const photos = await sql<{ id: string }[]>`select id from user_photos where user_id = ${req.userId}`
      .catch(() => [] as { id: string }[])

    if (photos.length) {
      await storage.remove('profile-photos', photos.map((p) => `${req.userId}/${p.id}`)).catch((storageError) => {
        console.error(`Failed to remove profile photos for user ${req.userId}:`, storageError)
      })
      try {
        await sql`delete from user_photos where user_id = ${req.userId}`
      } catch {
        return reply.status(500).send({ error: 'delete_failed' })
      }
    }

    // No more pushes to this account's phones (they'd otherwise keep getting
    // notifications until the app next re-registered or Firebase pruned them).
    try {
      await sql`update user_devices set push_token = null, push_token_at = null where user_id = ${req.userId}`
    } catch {
      return reply.status(500).send({ error: 'delete_failed' })
    }

    try {
      await sql`
        update users set ${sql({
          name: '',
          bio: null,
          interests: [],
          location: null,
          geo_city: null,
          geo_country: null,
          icebreaker_prompt: null,
          icebreaker_answer: null,
          age: 0,
          is_active: false,
          account_status: 'preparing',
          // NULL = "never chose a language": a re-signup goes through the
          // first-open picker again instead of inheriting the old choice.
          locale: null,
          deleted_at: new Date().toISOString(),
        })}
        where id = ${req.userId}`
    } catch {
      return reply.status(500).send({ error: 'delete_failed' })
    }

    // Only once the delete went through, so a failed attempt plus a retry
    // doesn't count twice. The snapshot columns (gender, premium_until,
    // created_at) are not touched by the wipe.
    await recordDeletionReason(req.userId, req.body, req.log)
    await onAccountDeleted(req.userId)

    return { ok: true }
  }
}
