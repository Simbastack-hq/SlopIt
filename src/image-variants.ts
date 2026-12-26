// Smaller WebP copies of an uploaded image, made once at upload. Pure bytes
// in, bytes out: media.ts stores them, rendering/picture.ts puts them on
// pages. Nothing here runs when a page is rendered or read.

// Widths that cover the theme's slots (rendering/picture.ts): list
// thumbnails, then the reading column on phones and on 2x screens. An image
// narrower than the largest gets a copy at its own width instead, so a page
// never shows fewer pixels than the original had to give.
const WIDTHS = [480, 960, 1344]

// Below this the original is already a quick download.
const MIN_INPUT_BYTES = 50_000
// What one upload may cost: memory follows pixels, not bytes (a 5 MB PNG
// can unpack to gigabytes), and time is capped per step.
const MAX_INPUT_BYTES = 20_000_000
const MAX_INPUT_PIXELS = 40_000_000
const STEP_TIMEOUT = { seconds: 10 }
// Images processed at once in this process. A burst past that waits its turn,
// first come first served, while the upload request stays open. The line is
// short in images, bytes held and time; past any of those an upload keeps
// its original only.
const MAX_ACTIVE = 2
const MAX_WAITING = 32
const MAX_WAITING_BYTES = 16_000_000
const MAX_WAIT_MS = 10_000

let active = 0
let waitingBytes = 0
const waiting: { bytes: number; start: () => void }[] = []

/** Resolves once the caller holds a slot, which it must give to freeSlot. */
async function takeSlot(bytes: number): Promise<void> {
  if (active < MAX_ACTIVE) {
    active++
    return
  }
  if (waiting.length >= MAX_WAITING || waitingBytes + bytes > MAX_WAITING_BYTES) {
    throw new Error('too many images being processed')
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(waiter), 1)
      waitingBytes -= bytes
      reject(new Error(`no free slot within ${MAX_WAIT_MS} ms`))
    }, MAX_WAIT_MS)
    const waiter = {
      bytes,
      start: () => {
        clearTimeout(timer)
        resolve()
      },
    }
    waiting.push(waiter)
    waitingBytes += bytes
  })
}

function freeSlot(): void {
  const next = waiting.shift()
  if (next === undefined) {
    active--
    return
  }
  // The slot goes straight to the next in line. `active` never dips, so a
  // new arrival can't slip in ahead or push it past MAX_ACTIVE.
  waitingBytes -= next.bytes
  next.start()
}

export interface EncodedVariants {
  /** The original's size as displayed (EXIF rotation applied). */
  width: number
  height: number
  /** Smallest first. */
  files: { width: number; data: Buffer }[]
}

/**
 * True for bytes that are a JPEG, PNG or WebP and not an animated PNG.
 * Goes by the bytes, since the declared type is only the caller's word:
 * nothing else (an SVG, a GIF) reaches the decoder. An animated PNG is one
 * with an `acTL` chunk before its first `IDAT`; the decoder would quietly
 * return its first frame. Animated WebP is caught by its page count.
 */
function isStaticCandidate(bytes: Uint8Array): boolean {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.toString('hex', 0, 3) === 'ffd8ff') return true
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    return true
  }
  if (buf.toString('hex', 0, 8) !== '89504e470d0a1a0a') return false
  for (let at = 8; at + 8 <= buf.length; at += 12 + buf.readUInt32BE(at)) {
    const chunk = buf.toString('latin1', at + 4, at + 8)
    if (chunk === 'IDAT') return true
    if (chunk === 'acTL') return false
  }
  return false
}

/**
 * Encode the smaller copies of an image, or return null when it should be
 * served as uploaded: small, animated, not a JPEG/PNG/WebP, or already
 * compressed better than we would. At most three copies, each smaller than
 * the original, which bounds what they add on disk.
 *
 * Waits for a free slot when others are being processed. Throws on a broken
 * or oversized image, a timeout, or when the line is full or too slow.
 */
export async function encodeVariants(bytes: Uint8Array): Promise<EncodedVariants | null> {
  if (bytes.length < MIN_INPUT_BYTES || !isStaticCandidate(bytes)) return null
  if (bytes.length > MAX_INPUT_BYTES) throw new Error(`over ${MAX_INPUT_BYTES} bytes`)

  await takeSlot(bytes.length)
  try {
    // Loaded on first use: a platform sharp has no binary for can still
    // run core, with originals only.
    const { default: sharp } = await import('sharp')
    const input = sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS })
    const { pages, autoOrient } = await input.metadata()
    if ((pages ?? 1) > 1) return null
    const { width, height } = autoOrient

    // Decode the original once, at the largest size needed; the copies are
    // made from that. sRGB, upright, and without the metadata (GPS too).
    const largest = Math.min(width, WIDTHS[WIDTHS.length - 1])
    const { data: pixels, info } = await input
      .autoOrient()
      .resize({ width: largest })
      .toColourspace('srgb')
      .raw()
      .timeout(STEP_TIMEOUT)
      .toBuffer({ resolveWithObject: true })
    const raw = { width: info.width, height: info.height, channels: info.channels }

    const files: EncodedVariants['files'] = []
    for (const w of [largest, ...WIDTHS.filter((w) => w < largest).reverse()]) {
      const data = await sharp(pixels, { raw })
        .resize({ width: w })
        .webp({ quality: 80, smartSubsample: true })
        .timeout(STEP_TIMEOUT)
        .toBuffer()
      // The largest comes first: without it, big screens would get a blurry
      // copy, so the image keeps its original only.
      if (data.length >= bytes.length) return null
      files.unshift({ width: w, data })
    }
    return { width, height, files }
  } finally {
    freeSlot()
  }
}
