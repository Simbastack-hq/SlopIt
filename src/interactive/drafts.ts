// Saves immutable drafts of interactive post attachments. Program text is
// stored as data: nothing here runs, approves or publishes it.
// Dormant: no route, tool or export uses this until a host supplies an authority.

import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../db/store.js'
import { loadBlogFacts } from '../facts.js'
import { factNames } from '../rendering/facts.js'
import type { Post } from '../schema/index.js'
import { isoTimestamp } from '../time.js'
import { AttachmentError, LIMITS, parseAttachment } from './attachment.js'

const WRITE_ACTION = 'draft:write'

export interface DraftTarget {
  action: typeof WRITE_ACTION
  blogId: string
  postId: string
}

export interface DraftGrant {
  /** What the credential may do. Anything but "draft:write" is refused. */
  action: string
  blogId: string
  postId: string
  /** The blog's current owner, as a stable id. */
  ownerId: string
  /** True only if anyone can read this blog and post right now. */
  isPublic: boolean
}

/**
 * The host's trusted answer to "may this credential write drafts for this
 * post right now?". Core knows neither owners nor private blogs, so there is
 * no default. It must be synchronous: it runs inside the write transaction,
 * so read current state from the same database and never from a cache.
 */
export type DraftAuthority = (credential: string, target: DraftTarget) => DraftGrant | null

export interface PinnedVersions {
  engine: string
  renderer: string
  fallback: string
}

export interface DraftServiceConfig {
  store: Store
  authority: DraftAuthority
  /** Trusted host configuration, recorded in every draft. */
  versions: PinnedVersions
  /** Largest raw attachment accepted, 1 to 65,536 bytes. Applies to retries too. */
  maxBytes: number
  /** Drafts one post may ever have. A retry of a saved draft still replays at the limit. */
  maxDraftsPerPost: number
}

/** Safe to return to an agent: no program, owner or credential. */
export interface DraftReceipt {
  state: 'draft'
  blogId: string
  postId: string
  articleRevision: string
  revision: number
  versionId: string
  manifestDigest: string
  versions: PinnedVersions
}

export interface SavedDraft {
  receipt: DraftReceipt
  /** True when this request had already been saved and nothing was written. */
  replayed: boolean
}

/** What the next save must name: the article as it is now, and its newest draft. */
export interface DraftRevisions {
  articleRevision: string
  /** 0 when the post has no draft yet. */
  latestRevision: number
}

export interface DraftService {
  /** Needs the same access as saving. Throws DraftError. */
  readRevisions(credential: string, blogId: string, postId: string): DraftRevisions
  /**
   * `request` is untrusted: { blogId, postId, articleRevision,
   * expectedRevision, idempotencyKey, attachment }. `attachment` is the raw
   * JSON (bytes or text), never a parsed object. `expectedRevision` is the
   * latest draft revision the caller saw, 0 for none. Access is checked
   * before anything but the two ids, and a missing id is `not_found`.
   * Throws DraftError, or AttachmentError for an invalid attachment.
   */
  saveDraft(credential: string, request: unknown): SavedDraft
}

// Fixed text only: errors never carry request values, credentials or causes.
const MESSAGES = {
  blog_not_found: "This key can't use that blog id. Use the id of the key's own blog.",
  not_found: 'No writable public post was found.',
  article_changed: 'The article changed. Review it and start from its current revision.',
  draft_changed: 'The draft changed. Review the latest revision before saving.',
  draft_limit: 'This post has reached its draft limit. Nothing was saved.',
  idempotency_mismatch:
    'This idempotency key was already used for a different request. Use a new key.',
  unavailable: 'The draft could not be confirmed. Retry with the same idempotency key.',
} as const

export type DraftErrorCode = 'invalid_request' | keyof typeof MESSAGES

export class DraftError extends Error {
  readonly code: DraftErrorCode

  constructor(code: DraftErrorCode, message: string) {
    super(message)
    this.name = 'DraftError'
    this.code = code
  }
}

export function refuse(code: keyof typeof MESSAGES): never {
  throw new DraftError(code, MESSAGES[code])
}

function refuseSize(maxBytes: number): never {
  throw new AttachmentError('attachment', 'size', `must be at most ${maxBytes} bytes`)
}

// The bounds both transports document. Only DraftRequestSchema enforces them,
// so REST and MCP refuse the same values with the same answer.
export const TOKEN = /^[\x21-\x7e]{1,200}$/
export const TOKEN_RULE = '1 to 200 visible ASCII characters, without spaces'
export const MAX_REVISION = 999_999_999
export const REVISION_RULE = `a whole number from 0 to ${MAX_REVISION}`

// Named as callers know them. The retry key is a header in REST, so it goes by neither name.
const FIELD_ERRORS: Partial<Record<string, string>> = {
  articleRevision: `article_revision must be ${TOKEN_RULE}.`,
  expectedRevision: `expected_revision must be ${REVISION_RULE}.`,
  idempotencyKey: `The idempotency key must be ${TOKEN_RULE}.`,
}

const Token = z.string().regex(TOKEN)

const TargetSchema = z.object({ blogId: Token, postId: Token })

const DraftRequestSchema = TargetSchema.extend({
  articleRevision: Token,
  expectedRevision: z.number().int().min(0).max(MAX_REVISION),
  idempotencyKey: Token,
  attachment: z.union([
    z.instanceof(Uint8Array),
    // Encoding would silently replace lone surrogates, so they are refused.
    z.string().refine((text) => !/\p{Cs}/u.test(text)),
  ]),
}).strict()

interface DraftRow {
  post_id: string
  revision: number
  blog_id: string
  owner_id: string
  idempotency_key: string
  version_id: string
  article_revision: string
  manifest_digest: string
  manifest: string
  engine_version: string
  renderer_version: string
  fallback_version: string
}

/** A whole posts row; only the columns used by name are typed. */
interface ArticleRow {
  [column: string]: unknown
  blog_id: string
  body: string
  tags: string
  published_at: string | null
  created_at: string
  updated_at: string
}

export function createDraftService(config: DraftServiceConfig): DraftService {
  const { store, authority, maxBytes, maxDraftsPerPost } = config
  const { engine, renderer, fallback } = config.versions
  if (![engine, renderer, fallback].every(isToken)) {
    throw new TypeError('engine, renderer and fallback versions are required')
  }
  const versions: PinnedVersions = { engine, renderer, fallback }
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > LIMITS.jsonBytes) {
    throw new TypeError(`maxBytes must be an integer from 1 to ${LIMITS.jsonBytes}`)
  }
  if (!Number.isInteger(maxDraftsPerPost) || maxDraftsPerPost < 1) {
    throw new TypeError('maxDraftsPerPost must be an integer of at least 1')
  }

  // Runs first in every transaction: strangers learn nothing, and a receipt
  // never outlives the permission, the post or its public status.
  function checkAccess(credential: string, blogId: string, postId: string) {
    const grant = authority(credential, { action: WRITE_ACTION, blogId, postId })
    if (
      grant?.action !== WRITE_ACTION ||
      grant.blogId !== blogId ||
      grant.postId !== postId ||
      grant.isPublic !== true ||
      !isToken(grant.ownerId)
    ) {
      refuse('not_found')
    }
    const currentArticle = currentArticleRevision(store, blogId, postId)
    if (currentArticle === null) refuse('not_found')
    return { ownerId: grant.ownerId, currentArticle }
  }

  const latestRevision = (postId: string) =>
    store.db
      .prepare('SELECT COALESCE(MAX(revision), 0) FROM interactive_drafts WHERE post_id = ?')
      .pluck()
      .get(postId) as number

  function readRevisions(credential: string, blogId: string, postId: string): DraftRevisions {
    const read = store.db.transaction((): DraftRevisions => {
      const { currentArticle } = checkAccess(credential, blogId, postId)
      return { articleRevision: currentArticle, latestRevision: latestRevision(postId) }
    })
    return hidingCauses(() => read())
  }

  function saveDraft(credential: string, input: unknown): SavedDraft {
    const save = store.db.transaction((): SavedDraft => {
      // Only the target is read before access is checked. A fault in the rest
      // is reported only to callers who may write to the post, so it can't
      // tell a missing post from a forbidden one.
      const target = TargetSchema.safeParse(input)
      if (!target.success) refuse('not_found')
      const { blogId, postId } = target.data
      const { ownerId, currentArticle } = checkAccess(credential, blogId, postId)

      const request = readRequest(input, maxBytes)
      const { articleRevision, expectedRevision, idempotencyKey } = request
      const manifest = canonicalJson(parseAttachment(request.bytes))
      const manifestDigest = sha256(manifest)

      const earlier = store.db
        .prepare(
          `SELECT * FROM interactive_drafts
            WHERE owner_id = ? AND blog_id = ? AND idempotency_key = ?`,
        )
        .get(ownerId, blogId, idempotencyKey) as DraftRow | undefined
      if (earlier !== undefined) {
        // Server versions are left out, so a retry still replays after an upgrade.
        const sameRequest =
          earlier.post_id === postId &&
          earlier.article_revision === articleRevision &&
          earlier.revision - 1 === expectedRevision &&
          earlier.manifest_digest === manifestDigest
        if (!sameRequest) refuse('idempotency_mismatch')
        return { receipt: toReceipt(earlier), replayed: true }
      }

      if (currentArticle !== articleRevision) refuse('article_changed')
      const latest = latestRevision(postId)
      if (latest !== expectedRevision) refuse('draft_changed')
      // Drafts are only deleted with their post, so the latest revision is the count.
      if (latest >= maxDraftsPerPost) refuse('draft_limit')

      const row: DraftRow = {
        post_id: postId,
        revision: latest + 1,
        blog_id: blogId,
        owner_id: ownerId,
        idempotency_key: idempotencyKey,
        version_id: digestOf('version', {
          ownerId,
          blogId,
          postId,
          articleRevision,
          manifestDigest,
          versions,
        }),
        article_revision: articleRevision,
        manifest_digest: manifestDigest,
        manifest,
        engine_version: engine,
        renderer_version: renderer,
        fallback_version: fallback,
      }
      store.db
        .prepare(
          `INSERT INTO interactive_drafts (
             post_id, revision, blog_id, owner_id, idempotency_key, version_id,
             article_revision, manifest_digest, manifest,
             engine_version, renderer_version, fallback_version
           ) VALUES (
             @post_id, @revision, @blog_id, @owner_id, @idempotency_key, @version_id,
             @article_revision, @manifest_digest, @manifest,
             @engine_version, @renderer_version, @fallback_version
           )`,
        )
        .run(row)
      return { receipt: toReceipt(row), replayed: false }
    })

    // IMMEDIATE takes the write lock before the checks, so another process
    // can't change what they saw before the insert.
    return hidingCauses(() => save.immediate())
  }

  return { readRevisions, saveDraft }
}

// Host and storage errors can quote private values, so they are replaced.
export function hidingCauses<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    if (error instanceof DraftError || error instanceof AttachmentError) throw error
  }
  return refuse('unavailable')
}

/**
 * Digest of a published post as stored, plus the live facts its body shows;
 * null if the blog has no such published post. Every column counts, so any
 * edit changes it and a column added later can't be forgotten. The two times
 * updatePost puts back after a failed render return in ISO form, so those are
 * compared as times: an undone edit is not a change.
 */
export function currentArticleRevision(
  store: Store,
  blogId: string,
  postId: string,
): string | null {
  const row = publishedRow(store, blogId, postId)
  return row === undefined ? null : revisionOf(store, row)
}

/**
 * The current article revision, but only if `post` is exactly the post as
 * stored now; otherwise null. A caller may hold an older or changed copy, and
 * currentArticleRevision would answer for the stored post instead. The match
 * and the digest use the same row, so an edit can't fall between them.
 */
export function renderedArticleRevision(store: Store, post: Post): string | null {
  const row = publishedRow(store, post.blogId, post.id)
  return row !== undefined && isCopyOf(post, row) ? revisionOf(store, row) : null
}

function publishedRow(store: Store, blogId: string, postId: string): ArticleRow | undefined {
  return store.db
    .prepare("SELECT * FROM posts WHERE blog_id = ? AND id = ? AND status = 'published'")
    .get(blogId, postId) as ArticleRow | undefined
}

function isCopyOf(post: Post, row: ArticleRow): boolean {
  // Typed by Post's keys, so a field added to Post can't be left out here.
  const stored: Record<keyof Post, unknown> = {
    id: row.id,
    blogId: row.blog_id,
    slug: row.slug,
    title: row.title,
    body: row.body,
    excerpt: row.excerpt,
    tags: JSON.parse(row.tags),
    status: row.status,
    seoTitle: row.seo_title,
    seoDescription: row.seo_description,
    author: row.author,
    coverImage: row.cover_image,
    language: row.language,
    translationGroup: row.translation_group,
    publishedAt: isoTimestamp(row.published_at),
    publishAt: row.publish_at,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  }
  return (Object.keys(stored) as (keyof Post)[]).every(
    (field) => canonicalJson(post[field] ?? null) === canonicalJson(stored[field]),
  )
}

function revisionOf(store: Store, row: ArticleRow): string {
  const post = {
    ...row,
    published_at: isoTimestamp(row.published_at),
    updated_at: isoTimestamp(row.updated_at),
  }
  const known = loadBlogFacts(store, row.blog_id)
  const facts = factNames(row.body).map((name) => [name, known.get(name) ?? null])
  return digestOf('article', { post, facts })
}

function readRequest(input: unknown, maxBytes: number) {
  const parsed = DraftRequestSchema.safeParse(input)
  if (!parsed.success) {
    // Unknown fields report an empty path, so their names are never echoed.
    const field = String(parsed.error.issues[0].path[0] ?? 'request')
    throw new DraftError('invalid_request', FIELD_ERRORS[field] ?? `${field} is not valid.`)
  }
  const { attachment, ...target } = parsed.data
  // UTF-8 is never shorter than the UTF-16 length, so huge text is never encoded.
  if (attachment.length > maxBytes) refuseSize(maxBytes)
  const bytes = typeof attachment === 'string' ? new TextEncoder().encode(attachment) : attachment
  if (bytes.length > maxBytes) refuseSize(maxBytes)
  return { ...target, bytes }
}

function toReceipt(row: DraftRow): DraftReceipt {
  return {
    state: 'draft',
    blogId: row.blog_id,
    postId: row.post_id,
    articleRevision: row.article_revision,
    revision: row.revision,
    versionId: row.version_id,
    manifestDigest: row.manifest_digest,
    versions: {
      engine: row.engine_version,
      renderer: row.renderer_version,
      fallback: row.fallback_version,
    },
  }
}

function isToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value)
}

// Key order and whitespace do not matter; every string and integer does.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const fields = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    return `{${fields.join(',')}}`
  }
  return JSON.stringify(value)
}

function digestOf(kind: 'article' | 'version', fields: Record<string, unknown>): string {
  return sha256(canonicalJson({ kind: `slopit.interactive.${kind}.v1`, fields }))
}

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}
