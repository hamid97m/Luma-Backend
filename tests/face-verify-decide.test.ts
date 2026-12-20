import { describe, it, expect, afterEach } from 'vitest'
import {
  validateSelfies, decide, cosineSim, largestFace, matchOutcome, posesFor, thresholdsFromEnv, type Selfies,
} from '../src/faceVerify/decide.js'
import { emb, face } from './helpers/faces.js'
import type { DetectedFace } from '../src/faceVerify/engine.js'

const W = 1000
function selfies(over: Partial<Record<'front' | 'left' | 'right', DetectedFace[]>> = {}): Selfies {
  return {
    front: { faces: over.front ?? [face({ yaw: 0.05 })], width: W },
    left: { faces: over.left ?? [face({ yaw: 0.5, deg: 30 })], width: W },
    right: { faces: over.right ?? [face({ yaw: -0.5, deg: 40 })], width: W },
  }
}

describe('validateSelfies', () => {
  it('accepts a good set', () => {
    expect(validateSelfies(selfies())).toBeNull()
  })

  it('no_face names the pose', () => {
    expect(validateSelfies(selfies({ left: [] }))).toEqual({ code: 'no_face', pose: 'left' })
  })

  it('multiple_faces when a second face is ≥ 25 % of the largest area', () => {
    // 200² = 40000; 100² = 10000 → exactly 25 %.
    expect(validateSelfies(selfies({ front: [face({ yaw: 0 }), face({ x: 600, w: 100 })] })))
      .toEqual({ code: 'multiple_faces', pose: 'front' })
    // 90² = 8100 < 25 % → ignored background face.
    expect(validateSelfies(selfies({ front: [face({ x: 600, w: 90 }), face({ yaw: 0 })] }))).toBeNull()
  })

  it('face_too_small when the box is narrower than 15 % of the image', () => {
    expect(validateSelfies(selfies({ right: [face({ w: 149, yaw: -0.5 })] })))
      .toEqual({ code: 'face_too_small', pose: 'right' })
    expect(validateSelfies(selfies({ right: [face({ w: 150, yaw: -0.5 })] }))).toBeNull()
  })

  it('not_frontal when the front |yaw| > 0.25', () => {
    expect(validateSelfies(selfies({ front: [face({ yaw: -0.26 })] }))).toEqual({ code: 'not_frontal', pose: 'front' })
    expect(validateSelfies(selfies({ front: [face({ yaw: 0.25 })] }))).toBeNull()
  })

  it('not_turned when a side |yaw| < 0.30', () => {
    expect(validateSelfies(selfies({ left: [face({ yaw: 0.29 })] }))).toEqual({ code: 'not_turned', pose: 'left' })
    expect(validateSelfies(selfies({ right: [face({ yaw: -0.1 })] }))).toEqual({ code: 'not_turned', pose: 'right' })
  })

  it('same_side when both side shots turn the same way; which side is "left" is not enforced', () => {
    expect(validateSelfies(selfies({ left: [face({ yaw: 0.5 })], right: [face({ yaw: 0.6 })] })))
      .toEqual({ code: 'same_side' })
    // Mirrored device: left negative, right positive — fine.
    expect(validateSelfies(selfies({ left: [face({ yaw: -0.5 })], right: [face({ yaw: 0.5 })] }))).toBeNull()
  })

  it('checks codes in spec order (no_face before multiple_faces on another pose)', () => {
    expect(validateSelfies(selfies({ front: [face(), face()], right: [] })))
      .toEqual({ code: 'no_face', pose: 'right' })
  })
})

describe('decide', () => {
  it('passes a clear match: profileMatch = max over profile faces, selfConsistency = min of side cosines', () => {
    const d = decide(selfies(), [emb(80), emb(10)])
    expect(d.status).toBe('passed')
    expect(d.profileMatch).toBeCloseTo(Math.cos((10 * Math.PI) / 180), 5)
    expect(d.selfConsistency).toBeCloseTo(Math.cos((40 * Math.PI) / 180), 5)
    expect(d.yawFront).toBeCloseTo(0.05)
    expect(d.yawLeft).toBeCloseTo(0.5)
    expect(d.yawRight).toBeCloseTo(-0.5)
    expect(d.error).toBeNull()
  })

  it('reviews a weak profile match', () => {
    // cos 70° ≈ 0.34 < 0.40
    expect(decide(selfies(), [emb(70)]).status).toBe('review')
  })

  it('reviews when the selfies disagree with each other', () => {
    // right shot at 85° → cos ≈ 0.087 < 0.20
    const s = selfies({ right: [face({ yaw: -0.5, deg: 85 })] })
    expect(decide(s, [emb(0)]).status).toBe('review')
  })

  it('reviews with error no_profile_face when no profile photo has a face', () => {
    expect(decide(selfies(), [])).toMatchObject({ status: 'review', profileMatch: null, error: 'no_profile_face' })
  })

  it('honours custom thresholds', () => {
    expect(decide(selfies(), [emb(70)], { matchPass: 0.3, selfMin: 0.2 }).status).toBe('passed')
  })
})

describe('helpers', () => {
  afterEach(() => {
    delete process.env.FACE_MATCH_PASS
    delete process.env.FACE_SELF_MIN
  })

  it('cosineSim and largestFace', () => {
    expect(cosineSim(emb(0), emb(60))).toBeCloseTo(0.5, 5)
    expect(cosineSim(new Float32Array(3), emb(0))).toBe(0)
    const big = face({ w: 300 })
    expect(largestFace([face(), big, face({ w: 50 })])).toBe(big)
    expect(largestFace([])).toBeNull()
  })

  it('thresholds default to 0.40 / 0.20 and read the env', () => {
    expect(thresholdsFromEnv()).toEqual({ matchPass: 0.4, selfMin: 0.2, matchReject: 0.1 })
    process.env.FACE_MATCH_PASS = '0.5'
    process.env.FACE_SELF_MIN = 'nope'
    expect(thresholdsFromEnv()).toEqual({ matchPass: 0.5, selfMin: 0.2, matchReject: 0.1 })
  })
})

describe('yaw limits', () => {
  afterEach(() => {
    delete process.env.FACE_YAW_FRONT_MAX
    delete process.env.FACE_YAW_SIDE_MIN
  })

  it('default 0.25 / 0.30, overridable from the env', async () => {
    const { yawLimitsFromEnv } = await import('../src/faceVerify/decide.js')
    expect(yawLimitsFromEnv()).toEqual({ frontMax: 0.25, sideMin: 0.3 })
    process.env.FACE_YAW_SIDE_MIN = '0.2'
    const limits = yawLimitsFromEnv()
    expect(limits).toEqual({ frontMax: 0.25, sideMin: 0.2 })
    const s = selfies({ left: [face({ yaw: 0.22 })], right: [face({ yaw: -0.22 })] })
    expect(validateSelfies(s)).toEqual({ code: 'not_turned', pose: 'left' })
    expect(validateSelfies(s, limits)).toBeNull()
  })
})

describe('auto-reject', () => {
  const t = { matchPass: 0.4, selfMin: 0.2, matchReject: 0.1 }

  it('rejects only below the reject line, and only from consistent selfies', () => {
    expect(matchOutcome(0.05, true, t)).toBe('rejected')
    expect(matchOutcome(-0.2, true, t)).toBe('rejected')
    expect(matchOutcome(0.1, true, t)).toBe('review')
    expect(matchOutcome(0.39, true, t)).toBe('review')
    expect(matchOutcome(0.4, true, t)).toBe('passed')
    expect(matchOutcome(0.05, false, t)).toBe('review')
    expect(matchOutcome(0.9, false, t)).toBe('review')
  })

  it('decide: a clear mismatch is rejected with profile_mismatch; the best photo counts', () => {
    expect(decide(selfies(), [emb(95)])).toMatchObject({ status: 'rejected', error: 'profile_mismatch' })
    expect(decide(selfies(), [emb(95), emb(80)])).toMatchObject({ status: 'review', error: null })
    expect(decide(selfies(), [])).toMatchObject({ status: 'review', error: 'no_profile_face' })
  })

  it('a single front selfie: only the front rules apply, and it counts as consistent', () => {
    const one = (faces = [face({ yaw: 0.05 })]): Selfies => ({ front: { faces, width: W } })
    expect(validateSelfies(one())).toBeNull()
    expect(validateSelfies(one([]))).toEqual({ code: 'no_face', pose: 'front' })
    expect(validateSelfies(one([face({ yaw: 0.4 })]))).toEqual({ code: 'not_frontal', pose: 'front' })
    expect(decide(one(), [emb(5)])).toMatchObject({ status: 'passed', selfConsistency: null, yawLeft: null, yawRight: null })
    expect(decide(one(), [emb(95)])).toMatchObject({ status: 'rejected', error: 'profile_mismatch' })
    expect(decide(one(), [emb(80)])).toMatchObject({ status: 'review' })
    expect(posesFor('admin')).toEqual(['front', 'left', 'right'])
    expect(posesFor('signup')).toEqual(['front'])
    expect(posesFor('self')).toEqual(['front'])
  })

  it('FACE_MATCH_REJECT: default 0.10, -1 turns it off, never above the pass line', () => {
    const before = { r: process.env.FACE_MATCH_REJECT, p: process.env.FACE_MATCH_PASS }
    try {
      delete process.env.FACE_MATCH_REJECT
      delete process.env.FACE_MATCH_PASS
      expect(thresholdsFromEnv().matchReject).toBe(0.1)
      process.env.FACE_MATCH_REJECT = '-1'
      expect(matchOutcome(-0.5, true, thresholdsFromEnv())).toBe('review')
      process.env.FACE_MATCH_REJECT = '0.9'
      expect(thresholdsFromEnv().matchReject).toBe(0.4)
    } finally {
      for (const [k, v] of [['FACE_MATCH_REJECT', before.r], ['FACE_MATCH_PASS', before.p]] as const) {
        if (v == null) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
