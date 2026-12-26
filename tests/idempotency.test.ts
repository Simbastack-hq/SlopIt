import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createStore, type Store } from '../src/db/store.js'
import { idempotencyMiddleware } from '../src/api/idempotency.js'

describe('idempotencyMiddleware', () => {
  let dir: string
  let store: Store
  let callCount: number

  const makeApp = () => {
    const app = new Hono<{ Variables: { apiKeyHash: string } }>()
    app.use('*', async (c, next) => {
      // Stand-in for auth: set apiKeyHash on c.var
      c.set('apiKeyHash', c.req.header('X-Test-Key-Hash') ?? '')
      await next()
    })
    app.use('*', idempotencyMiddleware({ store }))
    app.post('/signup', async (c) => {
      callCount++
      const body = await c.req.json().catch(() => ({}))
      return c.json({ ok: true, echo: body, n: callCount })
    })
    app.post('/blogs/:id/posts', async (c) => {
      callCount++
      return c.json({ slug: `post-${callCount}` }, 200)
    })
    return app
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-idem-mw-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    callCount = 0
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('no Idempotency-Key → handler runs every time', async () => {
    const app = makeApp()
    // Authenticated, so the missing key is the only reason to skip.
    const headers = { 'Content-Type': 'application/json', 'X-Test-Key-Hash': 'h1' }
    await app.request('/signup', { method: 'POST', body: '{"a":1}', headers })
    await app.request('/signup', { method: 'POST', body: '{"a":1}', headers })
    expect(callCount).toBe(2)
  })

  it('replays stored response on repeat with same payload', async () => {
    const app = makeApp()
    // X-Test-Key-Hash stands in for authenticated caller identity —
    // idempotency requires a caller-bound scope to be safe.
    const headers = {
      'Content-Type': 'application/json',
      'Idempotency-Key': 'k1',
      'X-Test-Key-Hash': 'h1',
    }
    const r1 = await app.request('/signup', { method: 'POST', body: '{"a":1}', headers })
    const r2 = await app.request('/signup', { method: 'POST', body: '{"a":1}', headers })
    expect(callCount).toBe(1)
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(await r1.json()).toEqual(await r2.json())
  })

  it('different payload, same key → 422 IDEMPOTENCY_KEY_CONFLICT', async () => {
    const app = makeApp()
    const headers = {
      'Content-Type': 'application/json',
      'Idempotency-Key': 'k2',
      'X-Test-Key-Hash': 'h1',
    }
    await app.request('/signup', { method: 'POST', body: '{"a":1}', headers })
    const r = await app.request('/signup', { method: 'POST', body: '{"a":2}', headers })
    expect(r.status).toBe(422)
    const body = (await r.json()) as { error: { code: string; details: { key: string } } }
    expect(body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT')
    expect(body.error.details.key).toBe('k2')
  })

  it('empty apiKeyHash (no caller identity) → idempotency is skipped entirely', async () => {
    // Unauthenticated mutations (e.g. /signup before a key exists) must
    // not be replayed across callers; otherwise caller B could reuse
    // caller A's Idempotency-Key and receive A's response body. With no
    // X-Test-Key-Hash header, the stand-in auth sets apiKeyHash = '',
    // and the middleware pass-through should let the handler run twice.
    const app = makeApp()
    const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': 'unauth-k' }
    const r1 = await app.request('/signup', { method: 'POST', body: '{"a":1}', headers })
    const r2 = await app.request('/signup', { method: 'POST', body: '{"a":1}', headers })
    expect(callCount).toBe(2)
    const b1 = (await r1.json()) as { n: number }
    const b2 = (await r2.json()) as { n: number }
    expect(b1.n).toBe(1)
    expect(b2.n).toBe(2)
    // And nothing persisted — next test wouldn't see a stale entry.
    const rows = store.db.prepare('SELECT 1 FROM idempotency_keys WHERE key = ?').all('unauth-k')
    expect(rows).toHaveLength(0)
  })

  it('scope isolation: same key, different path → independent', async () => {
    const app = makeApp()
    const headers = {
      'Content-Type': 'application/json',
      'Idempotency-Key': 'shared',
      'X-Test-Key-Hash': 'h1',
    }
    await app.request('/signup', { method: 'POST', body: '{}', headers })
    await app.request('/blogs/b/posts', { method: 'POST', body: '{}', headers })
    expect(callCount).toBe(2)
  })

  it('scope isolation: same key, different api_key_hash → independent', async () => {
    const app = makeApp()
    const common = { 'Content-Type': 'application/json', 'Idempotency-Key': 'k3' }
    await app.request('/signup', {
      method: 'POST',
      body: '{}',
      headers: { ...common, 'X-Test-Key-Hash': 'h1' },
    })
    await app.request('/signup', {
      method: 'POST',
      body: '{}',
      headers: { ...common, 'X-Test-Key-Hash': 'h2' },
    })
    expect(callCount).toBe(2)
  })

  it('does not record a failure: the same request can retry, and its success is replayed', async () => {
    const app = makeApp()
    app.post('/flaky', (c) => {
      callCount++
      return callCount === 1 ? c.json({ error: 'busy' }, 503) : c.json({ n: callCount })
    })
    const headers = {
      'Content-Type': 'application/json',
      'Idempotency-Key': 'kfail',
      'X-Test-Key-Hash': 'h1',
    }
    const send = () => app.request('/flaky', { method: 'POST', body: '{}', headers })

    expect((await send()).status).toBe(503)
    for (const attempt of ['retry', 'replay']) {
      const res = await send()
      expect(res.status, attempt).toBe(200)
      expect(await res.json(), attempt).toEqual({ n: 2 })
    }
    expect(callCount).toBe(2)
  })

  // The first request is held in its handler until one with another key,
  // sent last, has finished. By then the rest have reached the middleware,
  // and one key's wait is shown not to block another key.
  const overlap = async (firstFails: boolean, bodies: string[]) => {
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    const app = new Hono<{ Variables: { apiKeyHash: string } }>()
    app.use('*', async (c, next) => {
      c.set('apiKeyHash', 'h1')
      await next()
    })
    app.use('*', idempotencyMiddleware({ store }))
    app.post('/slow', async (c) => {
      if (c.req.header('Idempotency-Key') === 'other') return c.json({ other: true })
      const n = ++callCount
      await gate
      if (firstFails && n === 1) return c.json({ error: 'boom' }, 500)
      return c.json({ n })
    })
    const send = async (key: string, body: string) =>
      app.request('/slow', { method: 'POST', body, headers: { 'Idempotency-Key': key } })
    const sameKey = bodies.map((body) => send('k', body))
    expect((await send('other', 'x')).status).toBe(200)
    open()
    return Promise.all(sameKey)
  }

  it('overlapping requests: same payload shares the result, different payload conflicts', async () => {
    const [first, retry, different] = await overlap(false, ['a', 'a', 'b'])
    expect([first.status, retry.status, different.status]).toEqual([200, 200, 422])
    expect(await retry.json()).toEqual(await first.json())
    expect(callCount).toBe(1)
  })

  it('overlapping requests: after a failure one waiter runs and the rest replay it', async () => {
    const [first, second, third] = await overlap(true, ['a', 'a', 'a'])
    expect([first.status, second.status, third.status]).toEqual([500, 200, 200])
    expect(await third.json()).toEqual(await second.json())
    expect(callCount).toBe(2)
  })
})
