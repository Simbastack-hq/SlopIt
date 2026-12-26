import { existsSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Store } from './db/store.js'
import { SlopItError } from './errors.js'
import { generateShortId } from './ids.js'
import { encodeVariants } from './image-variants.js'
import type { MutationRenderer } from './rendering/generator.js'
import type { Blog } from './schema/index.js'

const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const
type AllowedType = (typeof ALLOWED_TYPES)[number]

const EXT_BY_TYPE: Record<AllowedType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

export interface MediaRow {
  id: string
  blogId: string
  filename: string
  contentType: AllowedType
  bytes: number
  createdAt: string
}

export interface MediaWithUrl extends MediaRow {
  url: string
}

export interface MediaLimits {
  maxBytes: number
  maxTotalBytesPerBlog: number | null
}

export interface UploadInput {
  filename: string
  contentType: string
  bytes: Uint8Array
}

function isAllowed(ct: string): ct is AllowedType {
  return (ALLOWED_TYPES as readonly string[]).includes(ct)
}

function mediaUrl(baseUrl: string, file: string): string {
  return baseUrl.replace(/\/$/, '') + '/_media/' + file
}

function urlFor(renderer: MutationRenderer, row: MediaRow): string {
  return mediaUrl(renderer.baseUrl, row.id + '.' + EXT_BY_TYPE[row.contentType])
}

// Ids hold no hyphen, so `<id>-` never matches another upload's files.
const variantFile = (id: string, width: number) => `${id}-${width}.webp`

export function uploadMedia(
  store: Store,
  renderer: MutationRenderer,
  limits: MediaLimits,
  blog: Blog,
  input: UploadInput,
): MediaWithUrl {
  if (!isAllowed(input.contentType)) {
    throw new SlopItError(
      'MEDIA_TYPE_UNSUPPORTED',
      `Unsupported content_type "${input.contentType}". Allowed: ${ALLOWED_TYPES.join(', ')}.`,
      { content_type: input.contentType, allowed: [...ALLOWED_TYPES] },
    )
  }
  if (input.bytes.length === 0) {
    throw new SlopItError('MEDIA_TOO_LARGE', 'File is empty', { bytes: 0 })
  }
  if (input.bytes.length > limits.maxBytes) {
    throw new SlopItError(
      'MEDIA_TOO_LARGE',
      `File exceeds per-file cap of ${limits.maxBytes} bytes`,
      { max_bytes: limits.maxBytes, bytes: input.bytes.length },
    )
  }

  const id = generateShortId()
  const contentType = input.contentType
  const ext = EXT_BY_TYPE[contentType]
  const now = new Date().toISOString()

  // DB-first transaction (matches posts.ts). Quota check inside.
  const tx = store.db.transaction(() => {
    if (limits.maxTotalBytesPerBlog !== null) {
      const usedRow = store.db
        .prepare('SELECT IFNULL(SUM(bytes), 0) AS used FROM media WHERE blog_id = ?')
        .get(blog.id) as { used: number }
      if (usedRow.used + input.bytes.length > limits.maxTotalBytesPerBlog) {
        throw new SlopItError('MEDIA_QUOTA_EXCEEDED', 'Blog media quota exhausted', {
          used_bytes: usedRow.used,
          quota_bytes: limits.maxTotalBytesPerBlog,
        })
      }
    }
    store.db
      .prepare(
        `INSERT INTO media (id, blog_id, filename, content_type, bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, blog.id, input.filename, contentType, input.bytes.length, now)
  })
  tx()

  // File write with compensation on failure (matches posts.ts pattern).
  const dir = renderer.mediaDir(blog.id)
  const finalPath = join(dir, id + '.' + ext)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(finalPath, input.bytes)
  } catch (writeErr) {
    try {
      store.db.prepare('DELETE FROM media WHERE id = ?').run(id)
    } catch {
      /* best-effort */
    }
    try {
      unlinkSync(finalPath)
    } catch {
      /* best-effort */
    }
    throw writeErr
  }

  const row: MediaRow = {
    id,
    blogId: blog.id,
    filename: input.filename,
    contentType,
    bytes: input.bytes.length,
    createdAt: now,
  }
  return { ...row, url: urlFor(renderer, row) }
}

/**
 * uploadMedia, plus smaller WebP copies for pages to offer browsers (see
 * image-variants.ts). What the REST and MCP uploads call. The copies are a
 * bonus: the upload has succeeded by the time they are made, and any
 * failure making them is logged and leaves the original on its own. They
 * don't count toward `bytes` or the blog's quota.
 */
export async function uploadMediaWithVariants(
  store: Store,
  renderer: MutationRenderer,
  limits: MediaLimits,
  blog: Blog,
  input: UploadInput,
): Promise<MediaWithUrl> {
  const media = uploadMedia(store, renderer, limits, blog, input)
  try {
    await addVariants(store, renderer, media, input.bytes)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    console.error(`[slopit] no smaller copies of media ${media.id}: ${message}`)
  }
  return media
}

async function addVariants(
  store: Store,
  renderer: MutationRenderer,
  media: MediaRow,
  bytes: Uint8Array,
): Promise<void> {
  const variants = await encodeVariants(bytes)
  if (variants === null) return
  const { width, height, files } = variants
  const dir = renderer.mediaDir(media.blogId)
  // The row is updated last, so pages only ever see copies that are on
  // disk. No row to update: the media was deleted while encoding.
  let recorded = false
  try {
    for (const f of files) writeFileSync(join(dir, variantFile(media.id, f.width)), f.data)
    recorded =
      store.db
        .prepare('UPDATE media SET variants_json = ? WHERE id = ?')
        .run(JSON.stringify({ width, height, widths: files.map((f) => f.width) }), media.id)
        .changes === 1
  } finally {
    if (!recorded) removeVariantFiles(dir, media.id)
  }
}

// By name on disk rather than from the row, so files left by a crash
// between writing them and recording them go too.
function removeVariantFiles(dir: string, id: string): void {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (name.startsWith(id + '-')) rmSync(join(dir, name), { force: true })
  }
}

/** An upload with smaller copies, as pages use it. */
export interface HostedImage {
  /** The original's displayed size in pixels. */
  width: number
  height: number
  /** The copies' absolute URLs with their widths, ready for `srcset`. */
  srcset: string
}

/** A blog's uploads that have smaller copies, by the original's URL. */
export function loadHostedImages(
  store: Store,
  blogId: string,
  baseUrl: string,
): Map<string, HostedImage> {
  const rows = store.db
    .prepare(
      `SELECT id, content_type, variants_json
         FROM media WHERE blog_id = ? AND variants_json IS NOT NULL`,
    )
    .all(blogId) as { id: string; content_type: AllowedType; variants_json: string }[]
  return new Map(
    rows.map((r) => {
      const { width, height, widths } = JSON.parse(r.variants_json) as {
        width: number
        height: number
        widths: number[]
      }
      const srcset = widths.map((w) => `${mediaUrl(baseUrl, variantFile(r.id, w))} ${w}w`)
      const original = mediaUrl(baseUrl, r.id + '.' + EXT_BY_TYPE[r.content_type])
      return [new URL(original).href, { width, height, srcset: srcset.join(', ') }]
    }),
  )
}

function rowToMedia(r: {
  id: string
  blog_id: string
  filename: string
  content_type: string
  bytes: number
  created_at: string
}): MediaRow {
  if (!isAllowed(r.content_type)) {
    // Type narrowing for TS; row content_type is constrained by the DB writer.
    throw new SlopItError(
      'MEDIA_TYPE_UNSUPPORTED',
      `Stored row has invalid content_type "${r.content_type}"`,
      { content_type: r.content_type },
    )
  }
  return {
    id: r.id,
    blogId: r.blog_id,
    filename: r.filename,
    contentType: r.content_type,
    bytes: r.bytes,
    createdAt: r.created_at,
  }
}

export function listMedia(
  store: Store,
  renderer: MutationRenderer,
  blogId: string,
): MediaWithUrl[] {
  const rows = store.db
    .prepare(
      `SELECT id, blog_id, filename, content_type, bytes, created_at
         FROM media WHERE blog_id = ? ORDER BY created_at DESC, rowid DESC`,
    )
    .all(blogId) as Parameters<typeof rowToMedia>[0][]
  return rows.map((r) => {
    const m = rowToMedia(r)
    return { ...m, url: urlFor(renderer, m) }
  })
}

export function getMedia(
  store: Store,
  renderer: MutationRenderer,
  blogId: string,
  id: string,
): MediaWithUrl {
  const row = store.db
    .prepare(
      `SELECT id, blog_id, filename, content_type, bytes, created_at
         FROM media WHERE blog_id = ? AND id = ?`,
    )
    .get(blogId, id) as Parameters<typeof rowToMedia>[0] | undefined
  if (!row) {
    throw new SlopItError('MEDIA_NOT_FOUND', `Media "${id}" not found`, { id })
  }
  const m = rowToMedia(row)
  return { ...m, url: urlFor(renderer, m) }
}

export function deleteMedia(
  store: Store,
  renderer: MutationRenderer,
  blogId: string,
  id: string,
): { deleted: true } {
  const m = getMedia(store, renderer, blogId, id) // throws MEDIA_NOT_FOUND
  store.db.prepare('DELETE FROM media WHERE id = ?').run(id)
  const ext = EXT_BY_TYPE[m.contentType]
  const dir = renderer.mediaDir(blogId)
  removeVariantFiles(dir, id)
  const path = join(dir, id + '.' + ext)
  try {
    unlinkSync(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  return { deleted: true }
}
