// The one path REST and MCP share for interactive drafts. Off unless the host
// passes `interactiveDrafts`; it can only save drafts, never approve or publish.

import { verifyApiKey } from '../auth/api-key.js'
import type { Store } from '../db/store.js'
import type { Envelope } from '../envelope.js'
import { AttachmentError } from './attachment.js'
import {
  createDraftService,
  DraftError,
  hidingCauses,
  refuse,
  type DraftErrorCode,
  type DraftReceipt,
  type DraftServiceConfig,
} from './drafts.js'

/** The REST path. Auth looks for it too, to answer a wrong blog id as MCP does. */
export const DRAFT_ROUTE = '/blogs/:id/posts/:slug/interactive-drafts'

/** Every field is required: there is no default authority, version or limit. */
export type InteractiveDraftsConfig = Omit<DraftServiceConfig, 'store'>

/** Unchecked: the draft service enforces every bound, so both transports refuse alike. */
export interface SaveDraftInput {
  articleRevision: string
  expectedRevision: number
  idempotencyKey: string
  /** Raw JSON as it arrived: bytes over HTTP, text over MCP. */
  attachment: Uint8Array | string
}

export interface RevisionsResponse {
  article_revision: string
  latest_revision: number
}

export interface SaveResponse {
  draft: DraftReceipt
  replayed: boolean
}

export interface DraftApi {
  maxBytes: number
  revisions(credential: string, blogId: string, slug: string): RevisionsResponse
  save(credential: string, blogId: string, slug: string, input: SaveDraftInput): SaveResponse
}

/** null when the host has not opted in: callers then mount and list nothing. */
export function createDraftApi(config: {
  store: Store
  authMode?: 'api_key' | 'none'
  interactiveDrafts?: InteractiveDraftsConfig
}): DraftApi | null {
  const { store, interactiveDrafts } = config
  if (interactiveDrafts === undefined) return null
  if (config.authMode === 'none') {
    throw new TypeError("interactiveDrafts needs API keys: it can't run with authMode 'none'")
  }
  if (typeof interactiveDrafts.authority !== 'function') {
    throw new TypeError('interactiveDrafts.authority is required')
  }

  const service = createDraftService({
    ...interactiveDrafts,
    store,
    // The key was checked before the body arrived. Check again inside the
    // transaction, so one revoked meanwhile never reaches the host's answer.
    authority: (credential, target) =>
      verifyApiKey(store, credential)?.id === target.blogId
        ? interactiveDrafts.authority(credential, target)
        : null,
  })

  function findPostId(blogId: string, slug: string): string | undefined {
    return hidingCauses(() => {
      const id = store.db
        .prepare('SELECT id FROM posts WHERE blog_id = ? AND slug = ?')
        .pluck()
        .get(blogId, slug) as string | undefined
      return id
    })
  }

  return {
    maxBytes: interactiveDrafts.maxBytes,
    revisions(credential, blogId, slug) {
      const postId = findPostId(blogId, slug) ?? refuse('not_found')
      const revisions = service.readRevisions(credential, blogId, postId)
      return {
        article_revision: revisions.articleRevision,
        latest_revision: revisions.latestRevision,
      }
    },
    save(credential, blogId, slug, input) {
      const { receipt, replayed } = service.saveDraft(credential, {
        ...input,
        blogId,
        // Unknown slugs go on too: the service refuses them where it refuses a denied post.
        postId: findPostId(blogId, slug),
      })
      return { draft: receipt, replayed }
    },
  }
}

const DRAFT_ERRORS: Record<DraftErrorCode, [code: string, statusHint: number]> = {
  invalid_request: ['BAD_REQUEST', 400],
  blog_not_found: ['BLOG_NOT_FOUND', 404],
  not_found: ['POST_NOT_FOUND', 404],
  article_changed: ['ARTICLE_CHANGED', 409],
  draft_changed: ['DRAFT_CHANGED', 409],
  draft_limit: ['DRAFT_LIMIT', 413],
  idempotency_mismatch: ['IDEMPOTENCY_KEY_CONFLICT', 422],
  unavailable: ['DRAFT_UNAVAILABLE', 503],
}

/** Both transports' answer for a draft failure; null for any other error. */
export function draftEnvelope(err: unknown): Envelope | null {
  if (err instanceof AttachmentError) {
    const { field, code: reason, message } = err
    const details = { field, reason }
    return field === 'attachment' && reason === 'size'
      ? { code: 'ATTACHMENT_TOO_LARGE', message, details, statusHint: 413 }
      : { code: 'ATTACHMENT_INVALID', message, details, statusHint: 400 }
  }
  if (err instanceof DraftError) {
    const [code, statusHint] = DRAFT_ERRORS[err.code]
    return { code, message: err.message, details: {}, statusHint }
  }
  return null
}
