// Face engine: InsightFace buffalo_l (SCRFD det_10g + ArcFace w600k_r50) on onnxruntime CPU.
//
// - Models come from FACE_MODELS_DIR (det_10g.onnx, w600k_r50.onnx); FACE_VERIFY_ENGINE=off disables.
// - Sessions load lazily on first use and are released after 10 minutes idle (~0.5 GB while loaded).
// - Inference is serialized (one image at a time, 2 intra-op threads) to keep a 2-core box responsive.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type * as Ort from 'onnxruntime-node'
import sharp from 'sharp'
import {
  ARCFACE_TEMPLATE,
  type Box,
  type Point,
  type RawDetection,
  boxArea,
  cosine as cosineSim,
  decodeStride,
  l2normalize,
  letterbox,
  nms,
  toNCHW,
  umeyama,
  warpAffineBilinear,
  yawFromKps,
} from './math.js'

export interface DetectedFace {
  box: [number, number, number, number] // x1,y1,x2,y2 in original (EXIF-rotated) pixels
  score: number
  kps: [number, number][] // left eye, right eye, nose, left mouth, right mouth
  yaw: number
  embedding: Float32Array // 512-d, L2-normalised
}

const DET_FILE = 'det_10g.onnx'
const REC_FILE = 'w600k_r50.onnx'
const DET_SIZE = 640
const STRIDES = [8, 16, 32]
const NUM_ANCHORS = 2
const SCORE_THRESHOLD = 0.5
const NMS_IOU = 0.4
const MAX_SIDE = 1600 // decode/downscale bigger photos first (memory)
const REC_SIZE = 112
const REC_BATCH = 8
const IDLE_MS = 10 * 60 * 1000

function modelsDir(): string | null {
  return process.env.FACE_MODELS_DIR?.trim() || null
}

export function faceEngineAvailable(): boolean {
  if ((process.env.FACE_VERIFY_ENGINE ?? '').trim().toLowerCase() === 'off') return false
  const dir = modelsDir()
  return !!dir && existsSync(join(dir, DET_FILE)) && existsSync(join(dir, REC_FILE))
}

export function cosine(a: Float32Array, b: Float32Array): number {
  return cosineSim(a, b)
}

// ── Session lifecycle ────────────────────────────────────────────────────────

interface Sessions {
  det: Ort.InferenceSession
  rec: Ort.InferenceSession
}

let sessions: Sessions | null = null
let loading: Promise<Sessions> | null = null
let idleTimer: NodeJS.Timeout | null = null
// onnxruntime-node is loaded on first use, so the API process only pays for the
// native library once someone actually takes a face check.
let ort: typeof Ort | null = null
async function loadOrt(): Promise<typeof Ort> {
  if (ort) return ort
  const m = (await import('onnxruntime-node')) as typeof Ort & { default?: typeof Ort }
  ort = m.InferenceSession ? m : (m.default as typeof Ort)
  return ort
}
let busy = 0

async function getSessions(): Promise<Sessions> {
  if (sessions) return sessions
  if (!loading) {
    const dir = modelsDir()
    if (!dir || !faceEngineAvailable()) throw new Error('face engine unavailable')
    const opts: Ort.InferenceSession.SessionOptions = {
      executionProviders: ['cpu'],
      intraOpNumThreads: 2,
      interOpNumThreads: 1,
      executionMode: 'sequential',
      graphOptimizationLevel: 'all',
      // w600k_r50 declares output [1,512] but has a dynamic batch; ORT warns on every
      // batched run ("VerifyOutputSizes"). Only log errors.
      logSeverityLevel: 3,
    }
    loading = (async () => {
      const ort = await loadOrt()
      const det = await ort.InferenceSession.create(join(dir, DET_FILE), opts)
      try {
        const rec = await ort.InferenceSession.create(join(dir, REC_FILE), opts)
        sessions = { det, rec }
        return sessions
      } catch (err) {
        await det.release().catch(() => {})
        throw err
      }
    })().finally(() => {
      loading = null
    })
  }
  return loading
}

function scheduleRelease() {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (busy > 0 || !sessions) return
    const s = sessions
    sessions = null
    void s.det.release().catch(() => {})
    void s.rec.release().catch(() => {})
  }, IDLE_MS)
  idleTimer.unref()
}

// One image at a time.
let queue: Promise<unknown> = Promise.resolve()

export async function analyzeFaces(image: Buffer): Promise<DetectedFace[]> {
  busy++
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  const run = queue.then(() => analyze(image))
  queue = run.catch(() => {})
  try {
    return await run
  } finally {
    busy--
    if (busy === 0) scheduleRelease()
  }
}

// ── Pipeline ─────────────────────────────────────────────────────────────────

/** Border added on each side (fraction of the longest side) for the retry. */
const PAD_RETRY = 0.3

/** The image centred on a mid-grey canvas `pad` px larger on every side. */
export function padImage(img: { data: Uint8Array; width: number; height: number }, pad: number) {
  const width = img.width + 2 * pad
  const height = img.height + 2 * pad
  const data = new Uint8Array(width * height * 3).fill(127)
  const rowBytes = img.width * 3
  for (let y = 0; y < img.height; y++) {
    const from = y * rowBytes
    data.set(img.data.subarray(from, from + rowBytes), ((y + pad) * width + pad) * 3)
  }
  return { data, width, height }
}

interface Rgb {
  data: Uint8Array
  width: number
  height: number
}

async function decode(image: Buffer): Promise<{ rgb: Rgb; factor: number }> {
  const meta = await sharp(image).metadata()
  if (!meta.width || !meta.height) throw new Error('cannot read image size')
  const rotated = (meta.orientation ?? 1) >= 5
  const origW = rotated ? meta.height : meta.width
  const { data, info } = await sharp(image)
    .rotate()
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true })
  if (info.channels !== 3) throw new Error(`unexpected channel count ${info.channels}`)
  return {
    rgb: { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height },
    factor: origW / info.width,
  }
}

async function detect(det: Ort.InferenceSession, img: Rgb): Promise<RawDetection[]> {
  const lb = letterbox(img.width, img.height, DET_SIZE)
  const { data } = await sharp(img.data, { raw: { width: img.width, height: img.height, channels: 3 } })
    .resize(lb.width, lb.height, { fit: 'fill' })
    .extend({ right: DET_SIZE - lb.width, bottom: DET_SIZE - lb.height, background: { r: 0, g: 0, b: 0 } })
    .raw()
    .toBuffer({ resolveWithObject: true })
  const input = toNCHW(new Uint8Array(data.buffer, data.byteOffset, data.length), DET_SIZE, DET_SIZE, 127.5, 128)
  const feeds = { [det.inputNames[0]]: new ort!.Tensor('float32', input, [1, 3, DET_SIZE, DET_SIZE]) }
  const out = await det.run(feeds)

  // Group outputs by kind (last dim 1/4/10) and stride (row count), whatever their order or batch dim.
  const byStride = new Map<number, { scores?: Float32Array; bbox?: Float32Array; kps?: Float32Array }>()
  for (const name of det.outputNames) {
    const t = out[name]
    const last = t.dims[t.dims.length - 1]
    const rows = t.dims.slice(0, -1).reduce((a, b) => a * b, 1)
    const stride = STRIDES.find((s) => Math.floor(DET_SIZE / s) ** 2 * NUM_ANCHORS === rows)
    if (stride === undefined) throw new Error(`unexpected detector output ${name} [${t.dims}]`)
    const slot = byStride.get(stride) ?? {}
    const data = t.data as Float32Array
    if (last === 1) slot.scores = data
    else if (last === 4) slot.bbox = data
    else if (last === 10) slot.kps = data
    else throw new Error(`unexpected detector output ${name} [${t.dims}]`)
    byStride.set(stride, slot)
  }

  const all: RawDetection[] = []
  for (const stride of STRIDES) {
    const slot = byStride.get(stride)
    if (!slot?.scores || !slot.bbox || !slot.kps) throw new Error(`detector outputs missing for stride ${stride}`)
    all.push(...decodeStride(slot.scores, slot.bbox, slot.kps, stride, DET_SIZE, SCORE_THRESHOLD, NUM_ANCHORS))
  }
  for (const t of Object.values(out)) t.dispose?.()

  return nms(all, NMS_IOU).map((d) => ({
    score: d.score,
    box: d.box.map((v) => v / lb.scale) as Box,
    kps: d.kps.map(([x, y]) => [x / lb.scale, y / lb.scale] as Point),
  }))
}

async function embed(rec: Ort.InferenceSession, img: Rgb, faces: RawDetection[]): Promise<Float32Array[]> {
  const plane = REC_SIZE * REC_SIZE * 3
  const result: Float32Array[] = []
  for (let start = 0; start < faces.length; start += REC_BATCH) {
    const batch = faces.slice(start, start + REC_BATCH)
    const input = new Float32Array(batch.length * plane)
    batch.forEach((f, i) => {
      const m = umeyama(f.kps, ARCFACE_TEMPLATE)
      const crop = warpAffineBilinear(img.data, img.width, img.height, m, REC_SIZE, REC_SIZE)
      toNCHW(crop, REC_SIZE, REC_SIZE, 127.5, 127.5, input, i * plane)
    })
    const feeds = { [rec.inputNames[0]]: new ort!.Tensor('float32', input, [batch.length, 3, REC_SIZE, REC_SIZE]) }
    const out = await rec.run(feeds)
    const t = out[rec.outputNames[0]]
    const data = t.data as Float32Array
    const dim = data.length / batch.length
    for (let i = 0; i < batch.length; i++) result.push(l2normalize(data.slice(i * dim, (i + 1) * dim)))
    t.dispose?.()
  }
  return result
}

async function analyze(image: Buffer): Promise<DetectedFace[]> {
  const decoded = await decode(image)
  const factor = decoded.factor
  let rgb = decoded.rgb
  let pad = 0
  const s = await getSessions()
  let raw = await detect(s.det, rgb)
  if (raw.length === 0) {
    // SCRFD misses a face that fills the whole frame (tight close-up crops,
    // common in profile photos). Retry once with a border around the image.
    pad = Math.round(PAD_RETRY * Math.max(rgb.width, rgb.height))
    rgb = padImage(rgb, pad)
    raw = await detect(s.det, rgb)
  }
  if (raw.length === 0) return []
  const embeddings = await embed(s.rec, rgb, raw)
  return raw
    .map((d, i) => {
      const kps = d.kps.map(([x, y]) => [(x - pad) * factor, (y - pad) * factor] as [number, number])
      return {
        box: d.box.map((v) => (v - pad) * factor) as [number, number, number, number],
        score: d.score,
        kps,
        yaw: yawFromKps(kps),
        embedding: embeddings[i],
      }
    })
    .sort((a, b) => boxArea(b.box) - boxArea(a.box))
}
