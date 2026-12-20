import sharp from 'sharp'
import type { DetectedFace } from '../../src/faceVerify/engine.js'

/** Unit vector at angle `deg` in the first two dims: cosine(emb(a), emb(b)) = cos(a - b). */
export function emb(deg: number): Float32Array {
  const v = new Float32Array(512)
  v[0] = Math.cos((deg * Math.PI) / 180)
  v[1] = Math.sin((deg * Math.PI) / 180)
  return v
}

/** A detected face; defaults: 200 px box at (100,100), frontal, embedding emb(0). */
export function face(opts: { x?: number; w?: number; yaw?: number; deg?: number } = {}): DetectedFace {
  const x = opts.x ?? 100
  const w = opts.w ?? 200
  return { box: [x, 100, x + w, 100 + w], score: 0.9, kps: [], yaw: opts.yaw ?? 0, embedding: emb(opts.deg ?? 0) }
}

/** A real small JPEG (base64) the server can decode/re-encode. */
export async function jpegBase64(width = 400, height = 400): Promise<string> {
  const buf = await sharp({ create: { width, height, channels: 3, background: { r: 120, g: 110, b: 100 } } })
    .jpeg().toBuffer()
  return buf.toString('base64')
}

/** Engine faces for a good front/left/right set (images are 400 px wide). */
export const goodSelfieFaces = (deg = { front: 0, left: 20, right: 25 }) => [
  [face({ yaw: 0.02, deg: deg.front })],
  [face({ yaw: 0.5, deg: deg.left })],
  [face({ yaw: -0.5, deg: deg.right })],
]

/** Engine faces for a good single front selfie (signup and the voluntary check). */
export const goodFrontFace = (deg = 0) => [[face({ yaw: 0.02, deg })]]
