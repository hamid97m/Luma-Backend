import { FastifyInstance } from 'fastify'
import { getVerificationStatus, submitFaceVerification } from '../faceVerify/service.js'

// Three ~1.5 MB images as base64 (+33 %) plus JSON overhead.
const BODY_LIMIT = 8 * 1024 * 1024

export async function faceVerificationRoutes(app: FastifyInstance) {
  // { required, state: 'none' | 'review' | 'rejected', verifiedAt, verified, signupStep, photoMismatch }
  app.get('/face-verification/status', async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: 'unauthorized' })
    try {
      const status = await getVerificationStatus(req.userId)
      if (!status) return reply.status(404).send({ error: 'user_not_found' })
      return status
    } catch (err) {
      req.log.error({ err }, 'face verification status failed')
      return reply.status(500).send({ error: 'face_verification_status_failed' })
    }
  })

  // Body { front } — plus { left, right } for the admin-required check: base64
  // JPEG/PNG/WebP (data: prefix optional).
  app.post('/face-verification', {
    bodyLimit: BODY_LIMIT,
    config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    if (!req.userId) return reply.status(401).send({ error: 'unauthorized' })
    try {
      const result = await submitFaceVerification(req.userId, req.body)
      return reply.status(result.httpStatus).send(result.body)
    } catch (err) {
      // Never log the body (selfies).
      req.log.error({ err: (err as Error)?.message ?? String(err) }, 'face verification submit failed')
      return reply.status(500).send({ error: 'face_verification_failed' })
    }
  })
}
