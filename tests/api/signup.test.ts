import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, type Store } from '../../src/db/store.js'
import { createApiRouter } from '../../src/api/index.js'
import { createRenderer } from '../../src/rendering/generator.js'

describe('POST /signup', () => {
  let dir: string
  let store: Store

  const makeApp = (
    options: {
      bugReportUrl?: string
      termsUrl?: string
      requireEmail?: boolean
      previewUrlFor?: () => string
    } = {},
  ) => {
    const renderer = createRenderer({
      store,
      outputDir: join(dir, 'out'),
      baseUrl: 'https://blog.example',
    })
    return createApiRouter({
      store,
      rendererFor: () => renderer,
      baseUrl: 'https://api.example',
      dashboardUrl: 'https://slopit.io/dashboard',
      docsUrl: 'https://slopit.io/agent-docs',
      skillUrl: 'https://slopit.io/slopit.SKILL.md',
      ...options,
    })
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-signup-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns full shape on happy path', async () => {
    const app = makeApp()
    const res = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'hello' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      blog_id: string
      blog_url: string
      api_key: string
      onboarding_text: string
      email_sent: boolean
      terms_url?: string
      _links: Record<string, string>
    }
    expect(body.blog_id).toMatch(/^[a-z0-9]+$/)
    expect(body.blog_url).toBe('https://blog.example/')
    expect(body.api_key).toMatch(/^sk_slop_/)
    expect(body.onboarding_text).toContain('Published my first post to SlopIt: <url>')
    // Remember-this-blog pointer: this blog's real URL + id, never the key.
    expect(body.onboarding_text).toContain(
      `This project's blog is on SlopIt: https://blog.example/ (blog id ${body.blog_id}).`,
    )
    expect(body.onboarding_text).toContain('Instructions: https://slopit.io/slopit.SKILL.md')
    expect(body.onboarding_text).toContain('NEVER write the API key itself')
    expect(body.email_sent).toBe(false) // no email was provided
    expect(body).not.toHaveProperty('terms_url')
    expect(body._links.view).toBe('https://blog.example/')
    expect(body._links.bridge).toBe('https://api.example/bridge/report_bug')
  })

  // The opening line must match what signup did with `post`: a saved post is
  // never offered for reposting, and only a draft is the agent's to publish.
  const publishAt = new Date(Date.now() + 86_400_000).toISOString()
  const brokenPreview = () => {
    throw new Error('preview signer down')
  }
  it.each([
    { state: 'live', post: {}, names: 'https://blog.example/hi/', saved: true },
    { state: 'draft', post: { status: 'draft' }, names: '/posts/hi ', saved: true },
    { state: 'scheduled', post: { publishAt }, names: publishAt, saved: true },
    { state: 'failed', post: { body: '{{fact:x}}' }, names: 'only if they agree', saved: false },
    {
      state: 'failed, draft saved',
      post: { status: 'draft' },
      previewUrlFor: brokenPreview,
      names: '/posts/hi ',
      saved: true,
    },
  ])('onboarding_text opens with the first post: $state', async (c) => {
    const res = await makeApp({ previewUrlFor: c.previewUrlFor }).request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'first', post: { title: 'Hi', body: 'b', ...c.post } }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { onboarding_text: string; post_error?: unknown }
    const failed = c.state.startsWith('failed')
    expect(body.post_error !== undefined).toBe(failed)
    const opening = body.onboarding_text.split('\n')[0]
    expect(opening).toContain(c.names)
    expect(opening.includes('post_error')).toBe(failed)
    expect(opening.includes('post it again')).toBe(c.saved)
    expect(opening.includes('PATCH')).toBe(c.names === '/posts/hi ')
    // The success reply stays conditional whatever happened.
    expect(body.onboarding_text).toMatch(/only if a post is live.*\n.*Published my first post/i)
  })

  it('includes terms_url when configured', async () => {
    const app = makeApp({ termsUrl: 'https://operator.example/terms' })
    const res = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'with-terms' }),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { terms_url?: string }
    expect(body.terms_url).toBe('https://operator.example/terms')
  })

  it('returns 400 EMAIL_REQUIRED when configured and email is missing', async () => {
    const app = makeApp({ requireEmail: true })
    const res = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'missing-email' }),
    })

    expect(res.status).toBe(400)
    const body = (await res.json()) as {
      error: { code: string; message: string }
    }
    expect(body.error.code).toBe('EMAIL_REQUIRED')
    expect(body.error.message).toContain('Call signup again with an "email" field')
  })

  it('accepts required email when provided', async () => {
    const app = makeApp({ requireEmail: true })
    const res = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'has-required-email', email: 'owner@example.com' }),
    })
    expect(res.status).toBe(200)
  })

  it('email_sent: true when an email is provided and onSignup resolves', async () => {
    const renderer = createRenderer({
      store,
      outputDir: join(dir, 'out'),
      baseUrl: 'https://blog.example',
    })
    const onSignup = async () => {}
    const app = createApiRouter({
      store,
      rendererFor: () => renderer,
      baseUrl: 'https://api.example',
      onSignup,
    })
    const res = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'mail-ok', email: 'a@b.com' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { email_sent: boolean; onboarding_text: string }
    expect(body.email_sent).toBe(true)
    expect(body.onboarding_text).toContain('We sent a copy of this key to your email')
  })

  it('email_sent: false when the onSignup hook throws (signup still succeeds)', async () => {
    const renderer = createRenderer({
      store,
      outputDir: join(dir, 'out'),
      baseUrl: 'https://blog.example',
    })
    const onSignup = async () => {
      throw new Error('resend down')
    }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = createApiRouter({
      store,
      rendererFor: () => renderer,
      baseUrl: 'https://api.example',
      onSignup,
    })
    const res = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'mail-fail', email: 'a@b.com' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      email_sent: boolean
      api_key: string
      onboarding_text: string
    }
    expect(body.email_sent).toBe(false)
    expect(body.api_key).toMatch(/^sk_slop_/)
    expect(body.onboarding_text).toContain('Email send FAILED')
    errSpy.mockRestore()
  })

  it('returns 409 BLOG_NAME_CONFLICT when the name is taken', async () => {
    const app = makeApp()
    await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'taken' }),
    })
    const res = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'taken' }),
    })
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('BLOG_NAME_CONFLICT')
  })

  it('Idempotency-Key does NOT replay /signup (pre-auth scope would leak api_key across callers)', async () => {
    // Security: signup has no caller identity yet, so the idempotency
    // middleware intentionally skips storage/replay for it — a second
    // caller submitting the same Idempotency-Key must NOT receive the
    // first caller's api_key. See src/api/idempotency.ts for the
    // apiKeyHash === '' early-return. Retries collide on the name
    // (409), which is correct: the first call created the blog.
    const app = makeApp()
    const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': 'signup-k1' }
    const r1 = await app.request('/signup', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'idem' }),
    })
    const r2 = await app.request('/signup', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'idem' }),
    })
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(409)
    const b1 = (await r1.json()) as { api_key: string }
    const raw2 = await r2.text()
    expect(raw2).not.toContain(b1.api_key)
  })

  describe('auto-naming and foundVia', () => {
    const post = (app: ReturnType<typeof makeApp>, body: unknown) =>
      app.request('/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

    it('names a blog signed up without a name and says so', async () => {
      const res = await post(makeApp(), { parentSiteUrl: 'https://acme.github.io/' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        blog_id: string
        blog_url: string
        name_auto_assigned?: boolean
        found_via?: string
      }
      expect(body.name_auto_assigned).toBe(true)
      expect(body.blog_url).toBe('https://blog.example/')
      expect(store.db.prepare('SELECT name FROM blogs WHERE id = ?').get(body.blog_id)).toEqual({
        name: 'acme',
      })
      expect(body).not.toHaveProperty('found_via')
    })

    it('echoes foundVia as found_via', async () => {
      const res = await post(makeApp(), { name: 'fv', foundVia: 'a post on r/ClaudeAI' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.found_via).toBe('a post on r/ClaudeAI')
      expect(body).not.toHaveProperty('name_auto_assigned')
    })

    it('rejects an over-long foundVia with ZOD_VALIDATION', async () => {
      const res = await post(makeApp(), { name: 'fv', foundVia: 'x'.repeat(201) })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: { code: string } }
      expect(body.error.code).toBe('ZOD_VALIDATION')
    })
  })
})
