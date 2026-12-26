import { createHash } from 'node:crypto'
import type { MiddlewareHandler } from 'hono'
import type { Store } from '../db/store.js'
import { SlopItError } from '../errors.js'
import {
  lookupIdempotencyRecord,
  recordIdempotencyResponse,
  withIdempotencyLock,
  type IdempotencyScope,
} from '../idempotency-store.js'
import { respondError } from './errors.js'

const APPLIES_TO = new Set<string>(['POST', 'PUT', 'PATCH', 'DELETE'])

export interface IdempotencyMiddlewareConfig {
  store: Store
}

/**
 * Idempotency-Key middleware. Applies to POST/PUT/PATCH/DELETE requests
 * carrying an Idempotency-Key header from an AUTHENTICATED caller.
 * Delegates scope lookup/record to src/idempotency-store.ts (shared
 * with MCP). Weakened guarantee per spec decision #20.
 */
export function idempotencyMiddleware(
  config: IdempotencyMiddlewareConfig,
): MiddlewareHandler<{ Variables: { apiKeyHash: string; skipIdempotencyRecord?: boolean } }> {
  return async (c, next) => {
    if (!APPLIES_TO.has(c.req.method)) return next()
    const key = c.req.header('Idempotency-Key')
    if (!key) return next()

    const apiKeyHash = c.var.apiKeyHash ?? ''
    if (!apiKeyHash) return next()

    const method = c.req.method
    const path = c.req.path
    const contentType = c.req.header('Content-Type') ?? ''
    // Buffer the body as bytes (binary-safe). Re-expose so handlers can re-read.
    const rawBytes = new Uint8Array(await c.req.raw.arrayBuffer())
    c.req.raw = new Request(c.req.url, {
      method: c.req.method,
      headers: c.req.raw.headers,
      body: rawBytes.byteLength > 0 ? rawBytes : undefined,
    })

    const queryString = [...new URL(c.req.url).searchParams.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('&')

    const hasher = createHash('sha256')
    hasher.update(method)
    hasher.update('\0')
    hasher.update(path)
    hasher.update('\0')
    hasher.update(contentType)
    hasher.update('\0')
    hasher.update(queryString)
    hasher.update('\0')
    hasher.update(rawBytes)
    const requestHash = hasher.digest('hex')

    const scope: IdempotencyScope = { key, apiKeyHash, method, path, requestHash }
    return withIdempotencyLock(config.store, scope, async (): Promise<Response | void> => {
      const result = lookupIdempotencyRecord(config.store, scope)

      if (result.status === 'hit-mismatch') {
        return respondError(
          c,
          new SlopItError(
            'IDEMPOTENCY_KEY_CONFLICT',
            `Idempotency-Key "${key}" already used with a different payload for ${method} ${path}`,
            { key, method, path },
          ),
        )
      }
      if (result.status === 'hit-match') {
        return new Response(result.body, {
          status: result.responseStatus,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      await next()
      const status = c.res.status
      if (status < 200 || status >= 300) return
      // A handler that wrote nothing (a fact dry run) asks not to be stored.
      if (c.var.skipIdempotencyRecord === true) return

      const body = await c.res.clone().text()
      recordIdempotencyResponse(config.store, scope, body, status)
    })
  }
}
