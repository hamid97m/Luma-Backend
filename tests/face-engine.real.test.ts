// Runs the real InsightFace models. Skipped unless FACE_MODELS_DIR is set
// (fetch with scripts/fetch-face-models.sh). Test images are not in the repo:
// point FACE_TEST_IMAGES_DIR at a folder holding any of
//   t1.jpg                      insightface python-package/insightface/data/images/t1.jpg (6 faces)
//   obama.jpg obama2.jpg biden.jpg   ageitgey/face_recognition examples/
// Cases whose images are missing are skipped.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { analyzeFaces, cosine, faceEngineAvailable } from '../src/faceVerify/engine.js'

const IMAGES = process.env.FACE_TEST_IMAGES_DIR ?? ''
const has = (f: string) => !!IMAGES && existsSync(join(IMAGES, f))
const img = (f: string) => readFileSync(join(IMAGES, f))

describe.skipIf(!process.env.FACE_MODELS_DIR)('face engine (real models)', () => {
  it('is available', () => {
    expect(faceEngineAvailable()).toBe(true)
  })

  it.skipIf(!has('t1.jpg'))('detects the six faces in t1.jpg with sane boxes and keypoints', async () => {
    const faces = await analyzeFaces(img('t1.jpg'))
    expect(faces).toHaveLength(6)
    for (const f of faces) {
      const [x1, y1, x2, y2] = f.box
      expect(f.score).toBeGreaterThan(0.5)
      expect(x2 - x1).toBeGreaterThan(60)
      expect(x2 - x1).toBeLessThan(200)
      expect(y2 - y1).toBeGreaterThan(x2 - x1) // faces are taller than wide
      for (const [x, y] of f.kps) {
        expect(x).toBeGreaterThanOrEqual(x1)
        expect(x).toBeLessThanOrEqual(x2)
        expect(y).toBeGreaterThanOrEqual(y1)
        expect(y).toBeLessThanOrEqual(y2)
      }
      expect(f.embedding).toHaveLength(512)
      expect(cosine(f.embedding, f.embedding)).toBeCloseTo(1, 5)
    }
    const areas = faces.map((f) => (f.box[2] - f.box[0]) * (f.box[3] - f.box[1]))
    expect([...areas].sort((a, b) => b - a)).toEqual(areas)
    // six different people
    for (let i = 1; i < faces.length; i++) expect(cosine(faces[0].embedding, faces[i].embedding)).toBeLessThan(0.3)
  }, 60_000)

  it.skipIf(!has('obama.jpg'))('is stable under flip, rescale, recompression and EXIF rotation', async () => {
    const src = img('obama.jpg')
    const [base] = await analyzeFaces(src)
    expect(base).toBeDefined()
    const variants = {
      flipped: await sharp(src).flop().jpeg().toBuffer(),
      half: await sharp(src).resize({ width: 455 }).jpeg().toBuffer(),
      q30: await sharp(src).jpeg({ quality: 30 }).toBuffer(),
      // pixels stored rotated, EXIF says rotate back → same upright face
      exif: await sharp(src).rotate(270).jpeg().withMetadata({ orientation: 6 }).toBuffer(),
    }
    for (const [name, buf] of Object.entries(variants)) {
      const [f] = await analyzeFaces(buf)
      expect(f, name).toBeDefined()
      expect(cosine(base.embedding, f.embedding), name).toBeGreaterThan(0.7)
    }
    const [flipped] = await analyzeFaces(variants.flipped)
    if (Math.abs(base.yaw) > 0.02) expect(Math.sign(flipped.yaw)).toBe(-Math.sign(base.yaw))
    const [exif] = await analyzeFaces(variants.exif)
    exif.box.forEach((v, i) => expect(Math.abs(v - base.box[i])).toBeLessThan(10))
  }, 60_000)

  it.skipIf(!has('obama.jpg') || !has('obama2.jpg') || !has('biden.jpg'))('separates people', async () => {
    const [a] = await analyzeFaces(img('obama.jpg'))
    const [b] = await analyzeFaces(img('obama2.jpg'))
    const [c] = await analyzeFaces(img('biden.jpg'))
    expect(cosine(a.embedding, b.embedding)).toBeGreaterThan(0.4) // same person, different photo
    expect(cosine(a.embedding, c.embedding)).toBeLessThan(0.3)
    expect(cosine(b.embedding, c.embedding)).toBeLessThan(0.3)
  }, 60_000)

  it('returns no faces for a blank image', async () => {
    const blank = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#808080' } }).jpeg().toBuffer()
    expect(await analyzeFaces(blank)).toEqual([])
  }, 60_000)
})
