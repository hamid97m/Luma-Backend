import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { verifyAdminToken } from './auth-utils.js'
import { adminAuthRoutes } from './auth.js'
import { adminStatsRoutes } from './stats.js'
import { adminUsersRoutes } from './users.js'
import { adminChatsRoutes } from './chats.js'
import { adminReportsRoutes } from './reports.js'
import { adminSupportRoutes } from './support.js'
import { adminGiftsRoutes } from './gifts.js'
import { adminPremiumRoutes } from './premium.js'
import { adminFakeLikerRoutes } from './fake-liker.js'
import { adminModerationRoutes } from './moderation.js'
import { adminUploadsRoutes } from './uploads.js'
import { adminBroadcastsRoutes } from './broadcasts.js'
import { adminReferralRoutes } from './referrals.js'
import { adminJoinTagRoutes } from './join-tags.js'
import { adminPhotoChecksRoutes } from './photo-checks.js'
import { adminTextChecksRoutes } from './text-checks.js'
import { adminGenderFlagsRoutes } from './gender-flags.js'
import { adminSignupFunnelRoutes } from './signup-funnel.js'
import { adminDeletionReasonsRoutes } from './deletion-reasons.js'
import { adminAskFriendRoutes } from './ask-friend.js'
import { adminReportAiChecksRoutes } from './report-ai-checks.js'
import { adminFaceVerificationRoutes } from './face-verifications.js'

declare module 'fastify' {
  interface FastifyRequest {
    adminId?: string
    adminUsername?: string
  }
}

export async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.routeOptions.url === '/admin/auth/login') return
    if (!process.env.ADMIN_JWT_SECRET) {
      return reply.status(503).send({ error: 'admin_not_configured' })
    }

    const header = req.headers.authorization
    if (!header?.startsWith('Bearer ')) {
      return reply.status(401).send({ error: 'missing_token' })
    }
    const payload = verifyAdminToken(header.slice('Bearer '.length))
    if (!payload) return reply.status(401).send({ error: 'invalid_token' })

    req.adminId = payload.adminId
    req.adminUsername = payload.username
  })

  await app.register(adminAuthRoutes)
  await app.register(adminStatsRoutes)
  await app.register(adminUsersRoutes)
  await app.register(adminChatsRoutes)
  await app.register(adminReportsRoutes)
  await app.register(adminSupportRoutes)
  await app.register(adminGiftsRoutes)
  await app.register(adminPremiumRoutes)
  await app.register(adminFakeLikerRoutes)
  await app.register(adminModerationRoutes)
  await app.register(adminUploadsRoutes)
  await app.register(adminBroadcastsRoutes)
  await app.register(adminReferralRoutes)
  await app.register(adminJoinTagRoutes)
  await app.register(adminPhotoChecksRoutes)
  await app.register(adminTextChecksRoutes)
  await app.register(adminGenderFlagsRoutes)
  await app.register(adminSignupFunnelRoutes)
  await app.register(adminDeletionReasonsRoutes)
  await app.register(adminReportAiChecksRoutes)
  await app.register(adminAskFriendRoutes)
  await app.register(adminFaceVerificationRoutes)
}
