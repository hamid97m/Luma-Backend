import type { DetectedFace } from './engine.js'

/**
 * Pure face-verification decision (no I/O). Inputs are the engine's analyses
 * of the selfies (front only, or front + left + right — see posesFor) and the embeddings of the largest face in each current
 * profile photo. See docs/superpowers/specs/2026-12-18-face-verification-design.md.
 */

export type Pose = 'front' | 'left' | 'right'
export const POSES: readonly Pose[] = ['front', 'left', 'right']

export type FaceCheckCode =
  | 'no_face' | 'multiple_faces' | 'face_too_small' | 'not_frontal' | 'not_turned' | 'same_side'

/** One selfie as analysed: faces (any order) + the analysed image's width in px. */
export interface SelfieAnalysis {
  faces: DetectedFace[]
  width: number
}

/** The front selfie, plus the two side shots when the flow asks for them. */
export type Selfies = { front: SelfieAnalysis; left?: SelfieAnalysis; right?: SelfieAnalysis }

/**
 * Which selfies a check needs. Only the admin-required check (a user someone
 * already doubts) keeps the head turns; signup and the voluntary check take a
 * single front selfie — the turns lost two of three signups (2026-12-20).
 */
export function posesFor(source: 'admin' | 'signup' | 'self'): readonly Pose[] {
  return source === 'admin' ? POSES : ['front']
}

export interface FaceCheckFailure { code: FaceCheckCode; pose?: Pose }

/** matchPass: at or above → the same person. matchReject: below → clearly a
 *  different person (auto-reject). In between → an admin decides. */
export interface Thresholds { matchPass: number; selfMin: number; matchReject: number }

export interface Decision {
  status: 'passed' | 'review' | 'rejected'
  profileMatch: number | null
  /** Null for a single front selfie (nothing to compare it with). */
  selfConsistency: number | null
  yawFront: number
  yawLeft: number | null
  yawRight: number | null
  error: 'no_profile_face' | 'profile_mismatch' | null
}

// Spec constants.
const SECOND_FACE_MIN_AREA = 0.25 // another face ≥ 25 % of the largest = multiple faces
const MIN_FACE_WIDTH = 0.15       // face box width ≥ 15 % of image width

/** Pose limits: front |yaw| ≤ frontMax, each side |yaw| ≥ sideMin. */
export interface YawLimits { frontMax: number; sideMin: number }
export const DEFAULT_YAW_LIMITS: YawLimits = { frontMax: 0.25, sideMin: 0.30 }

// matchReject 0.10: unrelated faces score around 0 with this model, the same
// person rarely under 0.2 even across filters and angles. Kept well below
// matchPass so only a clear mismatch is rejected without an admin.
export const DEFAULT_THRESHOLDS: Thresholds = { matchPass: 0.40, selfMin: 0.20, matchReject: 0.10 }

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw == null || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/** FACE_MATCH_PASS (default 0.40), FACE_SELF_MIN (default 0.20) and
 *  FACE_MATCH_REJECT (default 0.10; -1 turns it off: below it the profile photos
 *  are treated as someone else's and have to be replaced). The reject line
 *  can never reach the pass line. */
export function thresholdsFromEnv(): Thresholds {
  const matchPass = envNumber('FACE_MATCH_PASS', DEFAULT_THRESHOLDS.matchPass)
  return {
    matchPass,
    selfMin: envNumber('FACE_SELF_MIN', DEFAULT_THRESHOLDS.selfMin),
    matchReject: Math.min(envNumber('FACE_MATCH_REJECT', DEFAULT_THRESHOLDS.matchReject), matchPass),
  }
}

/**
 * Selfie vs profile photos, once both are usable: `profileMatch` is the best
 * score over the profile photos that have a face.
 *  - passed: a clear match from consistent selfies.
 *  - rejected: every profile face is clearly someone else (below matchReject).
 *    Only from consistent selfies — an unreliable selfie set proves nothing.
 *  - review: anything in between; an admin decides.
 */
export function matchOutcome(profileMatch: number, selfOk: boolean, t: Thresholds): 'passed' | 'review' | 'rejected' {
  if (selfOk && profileMatch >= t.matchPass) return 'passed'
  if (selfOk && profileMatch < t.matchReject) return 'rejected'
  return 'review'
}

/** FACE_YAW_FRONT_MAX (default 0.25) and FACE_YAW_SIDE_MIN (default 0.30), for
 *  calibrating on real phones without a deploy. */
export function yawLimitsFromEnv(): YawLimits {
  return {
    frontMax: envNumber('FACE_YAW_FRONT_MAX', DEFAULT_YAW_LIMITS.frontMax),
    sideMin: envNumber('FACE_YAW_SIDE_MIN', DEFAULT_YAW_LIMITS.sideMin),
  }
}

const area = (f: DetectedFace) => Math.max(0, f.box[2] - f.box[0]) * Math.max(0, f.box[3] - f.box[1])

/** The largest face by box area, or null. */
export function largestFace(faces: DetectedFace[]): DetectedFace | null {
  let best: DetectedFace | null = null
  for (const f of faces) if (!best || area(f) > area(best)) best = f
  return best
}

/** Cosine similarity (embeddings are L2-normalised, but don't rely on it). */
export function cosineSim(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0
}

/** First validation failure (checked in spec order, poses front → left → right
 *  within each code), or null when the selfies given are usable. The side
 *  rules apply only when both side shots are there. */
export function validateSelfies(s: Selfies, yaw: YawLimits = DEFAULT_YAW_LIMITS): FaceCheckFailure | null {
  const given = POSES.filter((p) => s[p] != null).map((pose) => ({ pose, shot: s[pose]! }))
  for (const { pose, shot } of given) if (shot.faces.length === 0) return { code: 'no_face', pose }

  for (const { pose, shot } of given) {
    const big = largestFace(shot.faces)!
    const bigArea = area(big)
    const sizable = shot.faces.filter((f) => area(f) >= SECOND_FACE_MIN_AREA * bigArea)
    if (sizable.length > 1) return { code: 'multiple_faces', pose }
  }

  for (const { pose, shot } of given) {
    const big = largestFace(shot.faces)!
    if (!(shot.width > 0) || (big.box[2] - big.box[0]) < MIN_FACE_WIDTH * shot.width) return { code: 'face_too_small', pose }
  }

  if (Math.abs(largestFace(s.front.faces)!.yaw) > yaw.frontMax) return { code: 'not_frontal', pose: 'front' }
  if (!s.left || !s.right) return null
  const sideYaw = { left: largestFace(s.left.faces)!.yaw, right: largestFace(s.right.faces)!.yaw }
  for (const pose of ['left', 'right'] as const) {
    if (Math.abs(sideYaw[pose]) < yaw.sideMin) return { code: 'not_turned', pose }
  }
  // Which side is "left" isn't enforced (front cameras mirror differently per
  // device) — only that the two side shots turn opposite ways.
  if (Math.sign(sideYaw.left) === Math.sign(sideYaw.right)) return { code: 'same_side' }
  return null
}

/** How alike the front selfie and the side shots are (the lowest of the two);
 *  null when there are no side shots. */
export function selfConsistencyOf(s: Selfies): number | null {
  if (!s.left || !s.right) return null
  const front = largestFace(s.front.faces)!
  return Math.min(
    cosineSim(front.embedding, largestFace(s.left.faces)!.embedding),
    cosineSim(front.embedding, largestFace(s.right.faces)!.embedding),
  )
}

/**
 * Scores + outcome for validated selfies. `profileEmbeddings` = the largest
 * face of each profile photo that had one. A clear match passes, a clear
 * mismatch is rejected, anything else goes to admin review.
 */
export function decide(s: Selfies, profileEmbeddings: Float32Array[], t: Thresholds = DEFAULT_THRESHOLDS): Decision {
  const front = largestFace(s.front.faces)!
  const selfConsistency = selfConsistencyOf(s)
  const profileMatch = profileEmbeddings.length
    ? Math.max(...profileEmbeddings.map((e) => cosineSim(front.embedding, e)))
    : null

  const base = {
    selfConsistency, yawFront: front.yaw,
    yawLeft: s.left ? largestFace(s.left.faces)!.yaw : null,
    yawRight: s.right ? largestFace(s.right.faces)!.yaw : null,
  }
  if (profileMatch == null) return { status: 'review', profileMatch, error: 'no_profile_face', ...base }
  // A single selfie has no consistency score: it counts as consistent.
  const status = matchOutcome(profileMatch, selfConsistency == null || selfConsistency >= t.selfMin, t)
  return { status, profileMatch, error: status === 'rejected' ? 'profile_mismatch' : null, ...base }
}
