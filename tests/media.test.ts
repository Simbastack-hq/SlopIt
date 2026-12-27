import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  existsSync,
  writeFileSync as fsWriteFileSync,
  mkdirSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { createStore } from '../src/db/store.js'
import { createRenderer } from '../src/rendering/generator.js'
import {
  uploadMedia,
  uploadMediaWithVariants,
  listMedia,
  getMedia,
  deleteMedia,
  loadHostedImages,
} from '../src/media.js'
import type { Blog } from '../src/schema/index.js'
import { noiseImage, noisePhoto } from './noise-image.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function makeFixtures() {
  const dir = mkdtempSync(join(tmpdir(), 'slopit-media-'))
  const store = createStore({ dbPath: join(dir, 'test.db') })
  store.db
    .prepare(
      "INSERT INTO blogs (id, name, theme, created_at) VALUES (?, ?, 'minimal', datetime('now'))",
    )
    .run('blog_test', 'test')
  const blog: Blog = {
    id: 'blog_test',
    name: 'test',
    title: null,
    theme: 'minimal',
    createdAt: '',
    parentSiteUrl: null,
    accentColor: null,
    logoUrl: null,
    faviconUrl: null,
    language: 'en',
  }
  const renderer = createRenderer({
    store,
    outputDir: join(dir, 'out'),
    baseUrl: 'https://test.example/',
  })
  return { store, renderer, blog, dir }
}

describe('uploadMedia', () => {
  it('writes a row, writes the file, and returns an absolute URL', () => {
    const { store, renderer, blog } = makeFixtures()
    const result = uploadMedia(
      store,
      renderer,
      { maxBytes: 5_000_000, maxTotalBytesPerBlog: null },
      blog,
      { filename: 'photo.png', contentType: 'image/png', bytes: new Uint8Array(PNG_BYTES) },
    )

    expect(result.id).toMatch(/^[a-z0-9]+$/i)
    expect(result.contentType).toBe('image/png')
    expect(result.bytes).toBe(PNG_BYTES.length)
    expect(result.url).toBe('https://test.example/_media/' + result.id + '.png')

    const row = store.db.prepare('SELECT * FROM media WHERE id = ?').get(result.id) as {
      blog_id: string
      filename: string
    }
    expect(row.blog_id).toBe('blog_test')
    expect(row.filename).toBe('photo.png')

    const filePath = join(renderer.mediaDir('blog_test'), result.id + '.png')
    expect(existsSync(filePath)).toBe(true)
    expect(readFileSync(filePath).equals(PNG_BYTES)).toBe(true)
  })

  it('rejects an unsupported content_type with MEDIA_TYPE_UNSUPPORTED', () => {
    const { store, renderer, blog } = makeFixtures()
    expect(() =>
      uploadMedia(store, renderer, { maxBytes: 5_000_000, maxTotalBytesPerBlog: null }, blog, {
        filename: 'doc.pdf',
        contentType: 'application/pdf',
        bytes: new Uint8Array([1, 2, 3]),
      }),
    ).toThrow(/MEDIA_TYPE_UNSUPPORTED|Unsupported content_type/)
  })

  it('rejects bytes over maxBytes with MEDIA_TOO_LARGE', () => {
    const { store, renderer, blog } = makeFixtures()
    expect(() =>
      uploadMedia(store, renderer, { maxBytes: 4, maxTotalBytesPerBlog: null }, blog, {
        filename: 'big.png',
        contentType: 'image/png',
        bytes: new Uint8Array(PNG_BYTES),
      }),
    ).toThrow(/MEDIA_TOO_LARGE|exceeds per-file cap/)
  })

  it('rejects upload past per-blog quota with MEDIA_QUOTA_EXCEEDED', () => {
    const { store, renderer, blog } = makeFixtures()
    const limits = { maxBytes: 5_000_000, maxTotalBytesPerBlog: 15 }
    uploadMedia(store, renderer, limits, blog, {
      filename: 'a.png',
      contentType: 'image/png',
      bytes: new Uint8Array(PNG_BYTES),
    })
    expect(() =>
      uploadMedia(store, renderer, limits, blog, {
        filename: 'b.png',
        contentType: 'image/png',
        bytes: new Uint8Array(PNG_BYTES),
      }),
    ).toThrow(/MEDIA_QUOTA_EXCEEDED|quota exhausted/)
  })

  it('produces a clean URL when baseUrl has no trailing slash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slopit-media-noslash-'))
    const store = createStore({ dbPath: join(dir, 'test.db') })
    store.db
      .prepare(
        "INSERT INTO blogs (id, name, theme, created_at) VALUES (?, ?, 'minimal', datetime('now'))",
      )
      .run('blog_test', 'test')
    const blog: Blog = {
      id: 'blog_test',
      name: 'test',
      title: null,
      theme: 'minimal',
      createdAt: '',
      parentSiteUrl: null,
      accentColor: null,
      logoUrl: null,
      faviconUrl: null,
      language: 'en',
    }
    const renderer = createRenderer({
      store,
      outputDir: join(dir, 'out'),
      baseUrl: 'http://localhost:8080', // intentionally no trailing slash
    })
    const result = uploadMedia(
      store,
      renderer,
      { maxBytes: 5_000_000, maxTotalBytesPerBlog: null },
      blog,
      { filename: 'a.png', contentType: 'image/png', bytes: new Uint8Array(PNG_BYTES) },
    )
    expect(result.url).toBe('http://localhost:8080/_media/' + result.id + '.png')
  })

  it('rolls back the DB row when post-INSERT file work fails', () => {
    const { store, renderer, blog, dir } = makeFixtures()
    // Pre-create the parent dir, then plant a regular file where the
    // blog directory would go so mkdirSync hits ENOTDIR on traversal.
    mkdirSync(join(dir, 'out'), { recursive: true })
    fsWriteFileSync(join(dir, 'out', 'blog_test'), 'i-am-a-file-not-a-dir')

    expect(() =>
      uploadMedia(store, renderer, { maxBytes: 5_000_000, maxTotalBytesPerBlog: null }, blog, {
        filename: 'a.png',
        contentType: 'image/png',
        bytes: new Uint8Array(PNG_BYTES),
      }),
    ).toThrow(/ENOTDIR|Not a directory|EEXIST/i)

    const count = store.db
      .prepare('SELECT COUNT(*) as c FROM media WHERE blog_id = ?')
      .get('blog_test') as { c: number }
    expect(count.c).toBe(0)
  })
})

describe('uploadMediaWithVariants', () => {
  const LIMITS = { maxBytes: 50_000_000, maxTotalBytesPerBlog: null }

  function fixtures() {
    const f = makeFixtures()
    const { store, renderer, blog } = f
    return {
      ...f,
      upload: (bytes: Buffer, contentType = 'image/jpeg') =>
        uploadMediaWithVariants(store, renderer, LIMITS, blog, {
          filename: 'photo',
          contentType,
          bytes: new Uint8Array(bytes),
        }),
      files: () => readdirSync(renderer.mediaDir(blog.id)).sort(),
      hosted: () => loadHostedImages(store, blog.id, renderer.baseUrl),
    }
  }

  let logged: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    logged.mockRestore()
  })

  it('stores the original untouched, plus WebP copies that each weigh less', async () => {
    const { store, renderer, blog, upload, files } = fixtures()
    const original = await noisePhoto(1500, 1000)
    const media = await upload(original)

    const dir = renderer.mediaDir(blog.id)
    expect(media).toEqual(getMedia(store, renderer, blog.id, media.id))
    expect(media.bytes).toBe(original.length)
    expect(readFileSync(join(dir, `${media.id}.jpg`)).equals(original)).toBe(true)

    const widths = [480, 960, 1344]
    expect(files()).toEqual(
      [...widths.map((w) => `${media.id}-${w}.webp`), `${media.id}.jpg`].sort(),
    )
    for (const w of widths) {
      const copy = readFileSync(join(dir, `${media.id}-${w}.webp`))
      expect(await sharp(copy).metadata()).toMatchObject({ format: 'webp', width: w })
      expect(copy.length).toBeLessThan(original.length)
    }
    expect(logged).not.toHaveBeenCalled()
  })

  it('turns a rotated photo upright and never enlarges it', async () => {
    const { renderer, blog, upload, files, hosted } = fixtures()
    const media = await upload(
      await noiseImage(1200, 800).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer(),
    )
    expect(files()).toEqual([`${media.id}-480.webp`, `${media.id}-800.webp`, `${media.id}.jpg`])
    expect(hosted().get(media.url)).toMatchObject({ width: 800, height: 1200 })
    const copy = join(renderer.mediaDir(blog.id), `${media.id}-800.webp`)
    expect(await sharp(readFileSync(copy)).metadata()).toMatchObject({ width: 800, height: 1200 })
  })

  // A PNG with an acTL chunk after IHDR, which is what makes it animated.
  async function animatedPng(): Promise<Buffer> {
    const png = await noiseImage(600, 400).png().toBuffer()
    const chunk = Buffer.alloc(20)
    chunk.writeUInt32BE(8, 0)
    chunk.write('acTL', 4, 'latin1')
    chunk.writeUInt32BE(1, 8)
    chunk.writeUInt32BE(crc32(chunk.subarray(4, 16)), 16)
    const afterIhdr = 8 + 25
    return Buffer.concat([png.subarray(0, afterIhdr), chunk, png.subarray(afterIhdr)])
  }
  const frames = async () =>
    sharp(
      [await noiseImage(500, 400).png().toBuffer(), await noiseImage(500, 400).png().toBuffer()],
      {
        join: { animated: true },
      },
    )

  it.each<[string, string, boolean, () => Promise<Buffer>]>([
    ['a small image', 'image/jpeg', false, () => noiseImage(100, 80).jpeg().toBuffer()],
    [
      'one WebP would not make smaller',
      'image/jpeg',
      false,
      () => noiseImage(800, 600).jpeg({ quality: 50 }).toBuffer(),
    ],
    [
      'an animated GIF',
      'image/gif',
      false,
      // Least palette effort: noise is slow to quantize, and as large either way.
      async () => (await frames()).gif({ effort: 1 }).toBuffer(),
    ],
    ['an animated WebP', 'image/webp', false, async () => (await frames()).webp().toBuffer()],
    ['an animated PNG', 'image/png', false, animatedPng],
    [
      'an SVG labelled PNG',
      'image/png',
      false,
      () =>
        Promise.resolve(
          Buffer.from(
            `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900">${' '.repeat(60_000)}</svg>`,
          ),
        ),
    ],
    [
      'a truncated JPEG',
      'image/jpeg',
      true,
      async () => (await noisePhoto(1500, 1000)).subarray(0, 200_000),
    ],
    [
      'too many pixels to decode safely',
      'image/png',
      true,
      () =>
        sharp({ create: { width: 6400, height: 6400, channels: 3, background: '#888' } })
          .png({ compressionLevel: 1 })
          .toBuffer(),
    ],
  ])('keeps the original only: %s', async (_, contentType, isFailure, make) => {
    const { renderer, blog, upload, files, hosted } = fixtures()
    const bytes = await make()
    const media = await upload(bytes, contentType)
    expect(files()).toEqual([media.url.split('/').at(-1)])
    expect(readFileSync(join(renderer.mediaDir(blog.id), files()[0])).equals(bytes)).toBe(true)
    expect(hosted().size).toBe(0)
    expect(logged).toHaveBeenCalledTimes(isFailure ? 1 : 0)
  })

  describe('a burst of uploads', () => {
    // These test slots, not resolution: quick to encode, padded past the size
    // below which no copies are made.
    const tinyPhoto = async () => Buffer.concat([await noisePhoto(32, 32), Buffer.alloc(60_000)])

    // The wait limit passes only when a test says so, however slow the machine.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('makes copies for two at once and 32 waiting; the next keeps its original only', async () => {
      const { upload, hosted } = fixtures()
      const bytes = await tinyPhoto()
      const uploads = await Promise.all(Array.from({ length: 35 }, () => upload(bytes)))
      expect(uploads.map((m) => hosted().has(m.url))).toEqual([
        ...Array.from({ length: 34 }, () => true),
        false,
      ])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('limits the bytes waiting, and still takes a smaller image', async () => {
      const { upload, hosted } = fixtures()
      const small = await tinyPhoto()
      const big = Buffer.concat([small, Buffer.alloc(9_000_000)])
      const uploads = await Promise.all([small, small, big, big, small].map((b) => upload(b)))
      expect(uploads.map((m) => hosted().has(m.url))).toEqual([true, true, true, false, true])
    })

    it('gives up waiting after a while, and frees slots when images fail', async () => {
      const { upload, hosted } = fixtures()
      const good = await tinyPhoto()
      const broken = (await noisePhoto(1500, 1000)).subarray(0, 200_000)
      const uploading = Promise.all([broken, broken, good].map((b) => upload(b)))
      vi.advanceTimersByTime(10_000)
      await uploading
      expect(hosted().size).toBe(0)

      const next = await Promise.all([broken, broken, good, good].map((b) => upload(b)))
      expect(next.map((m) => hosted().has(m.url))).toEqual([false, false, true, true])
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('leaves no copies behind when they cannot be recorded', async () => {
    const { store, upload, files } = fixtures()
    store.db.exec(
      "CREATE TRIGGER no_update BEFORE UPDATE ON media BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    )
    const media = await upload(await noisePhoto(800, 600))
    expect(files()).toEqual([`${media.id}.jpg`])
    expect(logged).toHaveBeenCalledTimes(1)
  })

  it('leaves no files behind when the image is deleted while its copies are made', async () => {
    const { store, renderer, blog, upload, files } = fixtures()
    const uploading = upload(await noisePhoto(800, 600))
    deleteMedia(store, renderer, blog.id, listMedia(store, renderer, blog.id)[0].id)
    await uploading
    expect(files()).toEqual([])
  })

  it('deleteMedia removes the copies too, and no other upload’s', async () => {
    const { store, renderer, blog, upload, files, hosted } = fixtures()
    const bytes = await noisePhoto(800, 600)
    const gone = await upload(bytes)
    const kept = await upload(bytes)
    deleteMedia(store, renderer, blog.id, gone.id)
    expect(files()).toEqual([`${kept.id}-480.webp`, `${kept.id}-800.webp`, `${kept.id}.jpg`])
    expect([...hosted().keys()]).toEqual([kept.url])
  })
})

describe('listMedia / getMedia / deleteMedia', () => {
  it('lists media for the blog newest-first', () => {
    const { store, renderer, blog } = makeFixtures()
    const a = uploadMedia(
      store,
      renderer,
      { maxBytes: 5_000_000, maxTotalBytesPerBlog: null },
      blog,
      {
        filename: 'a.png',
        contentType: 'image/png',
        bytes: new Uint8Array(PNG_BYTES),
      },
    )
    const b = uploadMedia(
      store,
      renderer,
      { maxBytes: 5_000_000, maxTotalBytesPerBlog: null },
      blog,
      {
        filename: 'b.png',
        contentType: 'image/png',
        bytes: new Uint8Array(PNG_BYTES),
      },
    )
    const list = listMedia(store, renderer, blog.id)
    expect(list.map((m) => m.id)).toEqual([b.id, a.id])
    expect(list[0].url).toMatch(/^https:\/\/test\.example\/_media\//)
  })

  it('getMedia returns single row by id; throws MEDIA_NOT_FOUND for unknown id', () => {
    const { store, renderer, blog } = makeFixtures()
    const a = uploadMedia(
      store,
      renderer,
      { maxBytes: 5_000_000, maxTotalBytesPerBlog: null },
      blog,
      {
        filename: 'a.png',
        contentType: 'image/png',
        bytes: new Uint8Array(PNG_BYTES),
      },
    )
    expect(getMedia(store, renderer, blog.id, a.id).filename).toBe('a.png')
    expect(() => getMedia(store, renderer, blog.id, 'nope')).toThrow(/MEDIA_NOT_FOUND|not found/)
  })

  it('deleteMedia removes the row and the file; ENOENT-tolerant', () => {
    const { store, renderer, blog } = makeFixtures()
    const a = uploadMedia(
      store,
      renderer,
      { maxBytes: 5_000_000, maxTotalBytesPerBlog: null },
      blog,
      {
        filename: 'a.png',
        contentType: 'image/png',
        bytes: new Uint8Array(PNG_BYTES),
      },
    )
    const filePath = join(renderer.mediaDir(blog.id), a.id + '.png')
    // Pre-delete the file: deleteMedia must still succeed (ENOENT-tolerant)
    unlinkSync(filePath)
    expect(deleteMedia(store, renderer, blog.id, a.id)).toEqual({ deleted: true })
    expect(store.db.prepare('SELECT COUNT(*) c FROM media WHERE id = ?').get(a.id)).toEqual({
      c: 0,
    })
  })

  it('deleteMedia throws MEDIA_NOT_FOUND for unknown id', () => {
    const { store, renderer, blog } = makeFixtures()
    expect(() => deleteMedia(store, renderer, blog.id, 'nope')).toThrow(/MEDIA_NOT_FOUND|not found/)
  })

  it('cross-blog isolation: getMedia/deleteMedia for blog A cannot see blog B media', () => {
    const { store, renderer, blog } = makeFixtures()
    store.db
      .prepare(
        "INSERT INTO blogs (id, name, theme, created_at) VALUES (?, ?, 'minimal', datetime('now'))",
      )
      .run('blog_b', 'b')
    const a = uploadMedia(
      store,
      renderer,
      { maxBytes: 5_000_000, maxTotalBytesPerBlog: null },
      blog,
      {
        filename: 'a.png',
        contentType: 'image/png',
        bytes: new Uint8Array(PNG_BYTES),
      },
    )
    expect(() => getMedia(store, renderer, 'blog_b', a.id)).toThrow(/MEDIA_NOT_FOUND|not found/)
    expect(() => deleteMedia(store, renderer, 'blog_b', a.id)).toThrow(/MEDIA_NOT_FOUND|not found/)
  })
})
