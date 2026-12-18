import { describe, expect, it } from 'vitest'
import {
  ARCFACE_TEMPLATE,
  type Affine,
  type Box,
  type Point,
  applyAffine,
  cosine,
  decodeStride,
  invertAffine,
  iou,
  l2normalize,
  letterbox,
  nms,
  toNCHW,
  umeyama,
  warpAffineBilinear,
  yawFromKps,
} from '../src/faceVerify/math.js'

describe('letterbox', () => {
  it('fits landscape images to full width, padding the bottom', () => {
    expect(letterbox(1280, 886, 640)).toEqual({ width: 640, height: 443, scale: 443 / 886 })
  })
  it('fits portrait images to full height, padding the right', () => {
    const lb = letterbox(910, 1137, 640)
    expect(lb.height).toBe(640)
    expect(lb.width).toBe(Math.floor(640 / (1137 / 910)))
    expect(lb.scale).toBeCloseTo(640 / 1137)
  })
})

describe('decodeStride', () => {
  // A 32×32 input at stride 16 → 2×2 grid, 2 anchors per cell → 8 anchors.
  it('maps anchor index to its grid centre and scales distances by the stride', () => {
    const scores = new Float32Array(8)
    const bbox = new Float32Array(8 * 4)
    const kps = new Float32Array(8 * 10)
    // anchor 7 = cell 3 (x=1, y=1) second anchor → centre (16, 16)
    scores[7] = 0.9
    bbox.set([1, 0.5, 2, 1], 7 * 4)
    kps.set([0, 0, 1, 0, 0.5, 0.5, 0, 1, 1, 1], 7 * 10)
    // anchor 2 = cell 1 (x=1, y=0) below threshold
    scores[2] = 0.3
    const out = decodeStride(scores, bbox, kps, 16, 32, 0.5, 2)
    expect(out).toHaveLength(1)
    expect(out[0].score).toBeCloseTo(0.9)
    expect(out[0].box).toEqual([0, 8, 48, 32])
    expect(out[0].kps).toEqual([[16, 16], [32, 16], [24, 24], [16, 32], [32, 32]])
  })
  it('lays anchors row-major (x fastest)', () => {
    const scores = new Float32Array(8)
    scores[2] = 1 // cell 1 → x=16, y=0
    scores[4] = 1 // cell 2 → x=0, y=16
    const out = decodeStride(scores, new Float32Array(32), null, 16, 32, 0.5, 2)
    expect(out.map((d) => d.box.slice(0, 2))).toEqual([[16, 0], [0, 16]])
  })
})

describe('nms', () => {
  it('drops overlapping lower-score boxes and keeps distinct ones', () => {
    const dets = [
      { box: [0, 0, 100, 100] as Box, score: 0.8 },
      { box: [5, 5, 105, 105] as Box, score: 0.9 },
      { box: [200, 200, 260, 260] as Box, score: 0.7 },
      { box: [0, 0, 100, 40] as Box, score: 0.6 }, // IoU with the winner ≈ 0.32 < 0.4 → kept
    ]
    const kept = nms(dets, 0.4)
    expect(kept.map((d) => d.score)).toEqual([0.9, 0.7, 0.6])
  })
  it('iou is 1 for identical boxes and 0 for disjoint ones', () => {
    expect(iou([0, 0, 10, 10], [0, 0, 10, 10])).toBe(1)
    expect(iou([0, 0, 10, 10], [50, 50, 60, 60])).toBe(0)
  })
})

describe('umeyama', () => {
  it('recovers a known similarity transform exactly', () => {
    const s = 1.7, th = 0.4, tx = -12.5, ty = 30
    const truth: Affine = [s * Math.cos(th), -s * Math.sin(th), tx, s * Math.sin(th), s * Math.cos(th), ty]
    const src: Point[] = [[10, 20], [60, 18], [35, 45], [15, 70], [58, 72]]
    const dst = src.map((p) => applyAffine(truth, p))
    const m = umeyama(src, dst)
    m.forEach((v, i) => expect(v).toBeCloseTo(truth[i], 9))
  })
  it('maps the ArcFace template onto itself as identity', () => {
    const m = umeyama(ARCFACE_TEMPLATE, ARCFACE_TEMPLATE)
    ;[1, 0, 0, 0, 1, 0].forEach((v, i) => expect(m[i]).toBeCloseTo(v, 9))
  })
  it('never returns a reflection', () => {
    const src: Point[] = [[0, 0], [10, 0], [5, 5], [0, 10], [10, 10]]
    const mirrored = src.map(([x, y]) => [-x, y] as Point)
    const m = umeyama(src, mirrored)
    expect(m[0] * m[4] - m[1] * m[3]).toBeGreaterThanOrEqual(0)
  })
  it('invertAffine undoes the transform', () => {
    const m: Affine = [1.2, -0.3, 5, 0.3, 1.2, -7]
    const p: Point = [13, 42]
    const back = applyAffine(invertAffine(m), applyAffine(m, p))
    expect(back[0]).toBeCloseTo(13, 9)
    expect(back[1]).toBeCloseTo(42, 9)
  })
})

describe('warpAffineBilinear', () => {
  const w = 4, h = 3
  const img = new Uint8Array(w * h * 3)
  for (let i = 0; i < w * h; i++) img.set([i * 10, i * 10 + 1, 200], i * 3)
  it('identity copies pixels', () => {
    expect(Array.from(warpAffineBilinear(img, w, h, [1, 0, 0, 0, 1, 0], w, h))).toEqual(Array.from(img))
  })
  it('translation by -1 shifts left and fills the border with 0', () => {
    const out = warpAffineBilinear(img, w, h, [1, 0, -1, 0, 1, 0], w, h)
    expect(Array.from(out.slice(0, 3))).toEqual([10, 11, 200]) // dst(0,0) = src(1,0)
    expect(Array.from(out.slice(3 * 3, 3 * 3 + 3))).toEqual([0, 0, 0]) // dst(3,0) = src(4,0), outside
  })
  it('interpolates between pixels', () => {
    const out = warpAffineBilinear(img, w, h, [1, 0, -0.5, 0, 1, 0], 1, 1) // dst(0,0) = src(0.5, 0)
    expect(out[0]).toBe(5)
  })
})

describe('toNCHW', () => {
  it('writes planar channels with mean/std', () => {
    const t = toNCHW(new Uint8Array([255, 0, 0, 0, 255, 255]), 2, 1, 127.5, 127.5)
    expect(Array.from(t)).toEqual([1, -1, -1, 1, -1, 1]) // R plane, G plane, B plane
  })
})

describe('yawFromKps', () => {
  const eyes: Point[] = [[40, 50], [80, 50]]
  const rest: Point[] = [[45, 90], [75, 90]]
  it('is ~0 for a frontal face', () => {
    expect(yawFromKps([...eyes, [60, 70], ...rest])).toBeCloseTo(0)
  })
  it('is positive when the nose is right of the eye midpoint and negative when left', () => {
    expect(yawFromKps([...eyes, [74, 70], ...rest])).toBeCloseTo(0.35)
    expect(yawFromKps([...eyes, [46, 70], ...rest])).toBeCloseTo(-0.35)
  })
  it('flips sign under a horizontal mirror', () => {
    const kps: Point[] = [...eyes, [70, 70], ...rest]
    const mirror = (p: Point): Point => [200 - p[0], p[1]]
    // mirrored image: left/right eye swap roles
    const m: Point[] = [mirror(kps[1]), mirror(kps[0]), mirror(kps[2]), mirror(kps[4]), mirror(kps[3])]
    expect(yawFromKps(m)).toBeCloseTo(-yawFromKps(kps))
  })
})

describe('cosine / l2normalize', () => {
  it('cosine of identical, opposite and orthogonal vectors', () => {
    const a = new Float32Array([1, 2, 3])
    expect(cosine(a, a)).toBeCloseTo(1)
    expect(cosine(a, new Float32Array([-1, -2, -3]))).toBeCloseTo(-1)
    expect(cosine(new Float32Array([1, 0]), new Float32Array([0, 5]))).toBeCloseTo(0)
  })
  it('is scale-invariant and 0 for a zero vector', () => {
    expect(cosine(new Float32Array([1, 2]), new Float32Array([10, 20]))).toBeCloseTo(1)
    expect(cosine(new Float32Array([0, 0]), new Float32Array([1, 2]))).toBe(0)
  })
  it('l2normalize gives unit length', () => {
    const n = l2normalize(new Float32Array([3, 4]))
    expect(n[0]).toBeCloseTo(0.6)
    expect(n[1]).toBeCloseTo(0.8)
  })
})

describe('padImage (close-up retry)', () => {
  it('centres the image on a mid-grey border', async () => {
    const { padImage } = await import('../src/faceVerify/engine.js')
    const img = { data: new Uint8Array([1, 2, 3, 4, 5, 6]), width: 2, height: 1 }
    const out = padImage(img, 1)
    expect(out.width).toBe(4)
    expect(out.height).toBe(3)
    const px = (x: number, y: number) => Array.from(out.data.subarray((y * 4 + x) * 3, (y * 4 + x) * 3 + 3))
    expect(px(0, 0)).toEqual([127, 127, 127])
    expect(px(1, 1)).toEqual([1, 2, 3])
    expect(px(2, 1)).toEqual([4, 5, 6])
    expect(px(3, 2)).toEqual([127, 127, 127])
  })
})
