// Pure helpers for the face engine (SCRFD detection + ArcFace alignment).
// No I/O, no onnxruntime: everything here is unit-tested in tests/face-math.test.ts.

export type Box = [number, number, number, number] // x1, y1, x2, y2
export type Point = [number, number]
/** 2×3 affine matrix [[a, b, c], [d, e, f]] mapping (x, y) → (a·x + b·y + c, d·x + e·y + f). */
export type Affine = [number, number, number, number, number, number]

export interface RawDetection {
  box: Box
  score: number
  kps: Point[]
}

/** ArcFace 112×112 five-point template: left eye, right eye, nose, left mouth, right mouth. */
export const ARCFACE_TEMPLATE: Point[] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
]

export interface Letterbox {
  width: number // resized image width inside the square
  height: number
  scale: number // resized / original; divide model coordinates by it
}

/**
 * Keep-aspect fit into a size×size square, anchored top-left with padding at the
 * bottom/right — the same arithmetic as insightface's SCRFD.detect().
 */
export function letterbox(w: number, h: number, size = 640): Letterbox {
  if (h / w > 1) {
    const height = size
    const width = Math.max(1, Math.floor(height / (h / w)))
    return { width, height, scale: height / h }
  }
  const width = size
  const height = Math.max(1, Math.floor(width * (h / w)))
  return { width, height, scale: height / h }
}

/**
 * Decode one SCRFD stride level. `scores` has one value per anchor, `bbox` four
 * distances and `kps` ten offsets per anchor, all in units of the stride.
 * Anchor centres run row-major over the (size/stride)² grid, each repeated
 * `numAnchors` times. Coordinates are returned in the model input space.
 */
export function decodeStride(
  scores: ArrayLike<number>,
  bbox: ArrayLike<number>,
  kps: ArrayLike<number> | null,
  stride: number,
  inputSize: number,
  threshold: number,
  numAnchors = 2,
): RawDetection[] {
  const gridW = Math.floor(inputSize / stride)
  const out: RawDetection[] = []
  for (let i = 0; i < scores.length; i++) {
    const score = scores[i]
    if (score < threshold) continue
    const cell = Math.floor(i / numAnchors)
    const cx = (cell % gridW) * stride
    const cy = Math.floor(cell / gridW) * stride
    const b = i * 4
    const box: Box = [
      cx - bbox[b] * stride,
      cy - bbox[b + 1] * stride,
      cx + bbox[b + 2] * stride,
      cy + bbox[b + 3] * stride,
    ]
    const points: Point[] = []
    if (kps) {
      const k = i * 10
      for (let p = 0; p < 5; p++) {
        points.push([cx + kps[k + p * 2] * stride, cy + kps[k + p * 2 + 1] * stride])
      }
    }
    out.push({ box, score, kps: points })
  }
  return out
}

/** IoU with insightface's inclusive-pixel (+1) convention. */
export function iou(a: Box, b: Box): number {
  const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]) + 1)
  const h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]) + 1)
  const inter = w * h
  const areaA = (a[2] - a[0] + 1) * (a[3] - a[1] + 1)
  const areaB = (b[2] - b[0] + 1) * (b[3] - b[1] + 1)
  return inter / (areaA + areaB - inter)
}

/** Greedy NMS; returns kept detections ordered by descending score. */
export function nms<T extends { box: Box; score: number }>(dets: T[], iouThreshold: number): T[] {
  const sorted = [...dets].sort((x, y) => y.score - x.score)
  const kept: T[] = []
  for (const d of sorted) {
    if (kept.every((k) => iou(k.box, d.box) <= iouThreshold)) kept.push(d)
  }
  return kept
}

/**
 * Least-squares similarity transform (rotation + uniform scale + translation,
 * no reflection) mapping `src` onto `dst` — Umeyama's estimate, which in 2D has
 * this closed form. Same result as skimage SimilarityTransform.estimate.
 */
export function umeyama(src: Point[], dst: Point[]): Affine {
  const n = src.length
  if (n < 2 || n !== dst.length) throw new Error('umeyama: need ≥2 matching points')
  let sx = 0, sy = 0, dx = 0, dy = 0
  for (let i = 0; i < n; i++) {
    sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1]
  }
  sx /= n; sy /= n; dx /= n; dy /= n
  let dot = 0, cross = 0, norm = 0
  for (let i = 0; i < n; i++) {
    const ax = src[i][0] - sx, ay = src[i][1] - sy
    const bx = dst[i][0] - dx, by = dst[i][1] - dy
    dot += ax * bx + ay * by
    cross += ax * by - ay * bx
    norm += ax * ax + ay * ay
  }
  if (norm === 0) throw new Error('umeyama: degenerate source points')
  const a = dot / norm // s·cosθ
  const b = cross / norm // s·sinθ
  return [a, -b, dx - (a * sx - b * sy), b, a, dy - (b * sx + a * sy)]
}

export function applyAffine(m: Affine, p: Point): Point {
  return [m[0] * p[0] + m[1] * p[1] + m[2], m[3] * p[0] + m[4] * p[1] + m[5]]
}

export function invertAffine(m: Affine): Affine {
  const [a, b, c, d, e, f] = m
  const det = a * e - b * d
  if (det === 0) throw new Error('invertAffine: singular matrix')
  const ia = e / det, ib = -b / det, id = -d / det, ie = a / det
  return [ia, ib, -(ia * c + ib * f), id, ie, -(id * c + ie * f)]
}

/**
 * cv2.warpAffine(src, m, (outW, outH)) for interleaved RGB bytes: every output
 * pixel samples the source at m⁻¹(x, y) bilinearly; outside pixels read as 0.
 */
export function warpAffineBilinear(
  rgb: Uint8Array,
  width: number,
  height: number,
  m: Affine,
  outW: number,
  outH: number,
): Uint8Array {
  const inv = invertAffine(m)
  const out = new Uint8Array(outW * outH * 3)
  const px = (x: number, y: number, c: number) =>
    x < 0 || y < 0 || x >= width || y >= height ? 0 : rgb[(y * width + x) * 3 + c]
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const sx = inv[0] * x + inv[1] * y + inv[2]
      const sy = inv[3] * x + inv[4] * y + inv[5]
      const x0 = Math.floor(sx), y0 = Math.floor(sy)
      const fx = sx - x0, fy = sy - y0
      const o = (y * outW + x) * 3
      for (let c = 0; c < 3; c++) {
        const v =
          px(x0, y0, c) * (1 - fx) * (1 - fy) +
          px(x0 + 1, y0, c) * fx * (1 - fy) +
          px(x0, y0 + 1, c) * (1 - fx) * fy +
          px(x0 + 1, y0 + 1, c) * fx * fy
        out[o + c] = Math.min(255, Math.max(0, Math.round(v)))
      }
    }
  }
  return out
}

/** Interleaved RGB bytes → planar NCHW float32 ((x − mean) / std). */
export function toNCHW(rgb: Uint8Array, width: number, height: number, mean: number, std: number, out?: Float32Array, offset = 0): Float32Array {
  const plane = width * height
  const t = out ?? new Float32Array(plane * 3)
  for (let i = 0; i < plane; i++) {
    t[offset + i] = (rgb[i * 3] - mean) / std
    t[offset + plane + i] = (rgb[i * 3 + 1] - mean) / std
    t[offset + 2 * plane + i] = (rgb[i * 3 + 2] - mean) / std
  }
  return t
}

/**
 * Head-turn estimate from the 5 keypoints (left eye, right eye, nose, …):
 * horizontal nose offset from the eye midpoint, in inter-eye distances.
 * ~0 frontal; sign follows image x (positive = nose right of eye midpoint).
 */
export function yawFromKps(kps: Point[]): number {
  const [le, re, nose] = kps
  const dist = Math.hypot(re[0] - le[0], re[1] - le[1])
  if (dist === 0) return 0
  return (nose[0] - (le[0] + re[0]) / 2) / dist
}

export function l2normalize(v: Float32Array): Float32Array {
  let s = 0
  for (let i = 0; i < v.length; i++) s += v[i] * v[i]
  const n = Math.sqrt(s) || 1
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n
  return out
}

/** Cosine similarity (does not assume normalised inputs). */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error('cosine: length mismatch')
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / Math.sqrt(na * nb)
}

export function boxArea(b: Box): number {
  return Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1])
}
