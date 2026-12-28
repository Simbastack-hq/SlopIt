import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { DRAFT_ROUTE, type DraftApi } from '../interactive/draft-api.js'
import { DraftError, refuse } from '../interactive/drafts.js'
import type { Blog } from '../schema/index.js'
import { bearerToken } from './auth.js'

type Vars = { blog: Blog; apiKeyHash: string; skipIdempotencyRecord?: boolean }

// The body is the attachment itself, so the rest of the request is here.
// Each value is an array: a repeated parameter is refused, not guessed.
// The values' own bounds are checked by drafts.save, as they are for MCP.
const SaveQuerySchema = z
  .object({
    article_revision: z.tuple([z.string()]),
    expected_revision: z.tuple([z.string()]),
  })
  .strict()

/**
 * Mount after auth and before the generic idempotency middleware. That one
 * buffers a body of any size and replays stored answers without asking the
 * host again; drafts cap the stream and keep their own retry record.
 */
export function mountDraftRoutes(app: Hono<{ Variables: Vars }>, drafts: DraftApi): void {
  app.get(DRAFT_ROUTE, (c) =>
    c.json(drafts.revisions(bearerToken(c)!, c.var.blog.id, c.req.param('slug'))),
  )

  app.post(DRAFT_ROUTE, async (c) => {
    const query = SaveQuerySchema.safeParse(c.req.queries())
    if (!query.success) {
      throw new DraftError(
        'invalid_request',
        'Pass article_revision and expected_revision once each as query parameters, and no others.',
      )
    }
    const idempotencyKey = c.req.header('Idempotency-Key')
    if (idempotencyKey === undefined) {
      throw new DraftError('invalid_request', 'An Idempotency-Key header is required.')
    }
    const [expected] = query.data.expected_revision
    return c.json(
      drafts.save(bearerToken(c)!, c.var.blog.id, c.req.param('slug'), {
        articleRevision: query.data.article_revision[0],
        // Number() alone would read '' as 0 and '1e3' as 1000; NaN is refused.
        expectedRevision: /^\d+$/.test(expected) ? Number(expected) : NaN,
        idempotencyKey,
        attachment: await readCapped(c, drafts.maxBytes),
      }),
    )
  })
}

/**
 * Counts bytes as they arrive and stops reading past the cap, whatever
 * Content-Length says. A body over the cap comes back cut to one byte over it,
 * so drafts.save refuses its size in the same order as it does for MCP.
 * A stream can fail with any error, and its message can quote private data,
 * so every failure gets the same fixed, retryable answer.
 */
async function readCapped(c: Context, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (c.req.raw.body !== null) {
      for await (const chunk of c.req.raw.body as AsyncIterable<Uint8Array>) {
        chunks.push(chunk)
        size += chunk.byteLength
        if (size > maxBytes) break
      }
    }
  } catch {
    // Past the cap only cancelling the rest can fail: the size is still the answer.
    if (size <= maxBytes) refuse('unavailable')
  }
  return Buffer.concat(chunks, Math.min(size, maxBytes + 1))
}
