import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createStore, type Store } from '../src/db/store.js'
import { createApiRouter } from '../src/api/index.js'
import { createMcpServer } from '../src/mcp/server.js'
import { createRenderer, type MutationRenderer } from '../src/rendering/generator.js'
import { createApiKey, createBlog } from '../src/blogs.js'
import {
  createPost,
  getPost,
  listPosts,
  MAX_SCHEDULE_DAYS,
  updatePost,
  type PostWriteOptions,
} from '../src/posts.js'
import { publishDuePosts } from '../src/schedule.js'
import { SlopItError } from '../src/errors.js'
import type { PublishLimit } from '../src/publish-limit.js'
import { attachAuth, callTool } from './mcp/helpers.js'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-02T10:30:00.000Z')
const at = (days: number, hour?: number) => {
  if (hour === undefined) return new Date(NOW + days * DAY).toISOString()
  const d = new Date(NOW + days * DAY)
  d.setUTCHours(hour, 0, 0, 0)
  return d.toISOString()
}
const FIVE_25: PublishLimit = () => ({ perDay: 5, perWeek: 25 })
const limit: PostWriteOptions = { publishLimit: FIVE_25 }

describe('publishLimit', () => {
  let dir: string
  let store: Store
  let renderer: MutationRenderer
  let blogId: string
  let n = 0

  const post = (opts?: PostWriteOptions, extra: Record<string, unknown> = {}, id = blogId) =>
    createPost(store, renderer, id, { title: `Post ${++n}`, body: 'Body.', ...extra }, opts)

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    dir = mkdtempSync(join(tmpdir(), 'slopit-limit-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    renderer = createRenderer({ store, outputDir: join(dir, 'out'), baseUrl: 'https://b.example' })
    blogId = createBlog(store, { name: 'lim', email: 'owner@example.com' }).blog.id
  })

  afterEach(() => {
    vi.useRealTimers()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('under the limit: publishes now, no `limited`', () => {
    for (let i = 0; i < 5; i++) {
      const r = post(limit)
      expect(r.post.status).toBe('published')
      expect(r.postUrl).toBeDefined()
      expect(r.limited).toBeUndefined()
    }
  })

  it('the 6th post of a day is scheduled for the next day at the same time of day', () => {
    for (let i = 0; i < 5; i++) post(limit)
    const r = post(limit)
    expect(r.post.status).toBe('draft')
    expect(r.post.publishedAt).toBeNull()
    expect(r.post.publishAt).toBe(at(1))
    expect(r.postUrl).toBeUndefined()
    expect(r.limited).toEqual({
      perDay: 5,
      perWeek: 25,
      publishAt: at(1),
      reason: `This blog publishes up to 5 posts a day and 25 a week, so this post is scheduled for ${at(1)}. It goes live by itself then; nothing else to do.`,
    })
  })

  it('the 26th post in 7 days lands past the full window', () => {
    for (let d = 0; d < 5; d++) {
      vi.setSystemTime(NOW + d * DAY)
      for (let i = 0; i < 5; i++) expect(post(limit).post.status).toBe('published')
    }
    // Day 5 has 0 posts, but the window days 0..6 already holds 25.
    vi.setSystemTime(NOW + 5 * DAY)
    const r = post(limit)
    // The first day whose every 7-day window is under 25: day 7.
    expect(r.post.publishAt).toBe(at(7))
  })

  it("moves a caller's publishAt on a full day to the next day with room, same time", () => {
    for (let i = 0; i < 5; i++) {
      expect(post(limit, { publishAt: at(1, 9) }).limited).toBeUndefined()
    }
    const r = post(limit, { publishAt: at(1, 15) })
    expect(r.post.publishAt).toBe(at(2, 15))
    expect(r.limited?.publishAt).toBe(at(2, 15))
  })

  it('never moves an explicit publishAt earlier', () => {
    for (let i = 0; i < 5; i++) post(limit)
    const r = post(limit, { publishAt: at(3, 8) })
    expect(r.post.publishAt).toBe(at(3, 8))
    expect(r.limited).toBeUndefined()
  })

  it("counts the owner's posts across every blog with the same email", () => {
    const other = createBlog(store, { name: 'lim2', email: 'owner@example.com' }).blog.id
    for (let i = 0; i < 3; i++) post(limit)
    for (let i = 0; i < 2; i++) post(limit, {}, other)
    expect(post(limit, {}, other).limited?.publishAt).toBe(at(1))
    expect(post(limit).limited?.publishAt).toBe(at(1))
  })

  it('a blog with no email counts on its own', () => {
    const a = createBlog(store, { name: 'anon-a' }).blog.id
    const b = createBlog(store, { name: 'anon-b' }).blog.id
    for (let i = 0; i < 5; i++) post(limit, {}, a)
    expect(post(limit, {}, a).limited).toBeDefined()
    expect(post(limit, {}, b).post.status).toBe('published')
  })

  it('a translation counts as a post', () => {
    const first = post(limit, { slug: 'first' })
    for (let i = 0; i < 4; i++) post(limit)
    const tr = post(limit, { translationOf: first.post.slug, language: 'de' })
    expect(tr.post.translationGroup).toBeDefined()
    expect(tr.limited?.publishAt).toBe(at(1))
  })

  it('concurrent REST creates never exceed the limit', async () => {
    const app = createApiRouter({
      store,
      rendererFor: () => renderer,
      baseUrl: 'https://api.example',
      publishLimit: FIVE_25,
    })
    const key = createApiKey(store, blogId).apiKey
    const results = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const res = await app.request(`/blogs/${blogId}/posts`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `Parallel ${i}`, body: 'Body.' }),
        })
        return (await res.json()) as { post: { status: string }; limited?: unknown }
      }),
    )
    expect(results.filter((r) => r.post.status === 'published')).toHaveLength(5)
    expect(results.filter((r) => r.limited !== undefined)).toHaveLength(5)
  })

  it('two connections to the same database file share one count', () => {
    const store2 = createStore({ dbPath: join(dir, 'test.db') })
    const renderer2 = createRenderer({
      store: store2,
      outputDir: join(dir, 'out'),
      baseUrl: 'https://b.example',
    })
    try {
      const statuses: string[] = []
      for (let i = 0; i < 8; i++) {
        const [s, r] = i % 2 === 0 ? [store, renderer] : [store2, renderer2]
        statuses.push(
          createPost(s, r, blogId, { title: `Two ${i}`, body: 'Body.' }, limit).post.status,
        )
      }
      expect(statuses.filter((s) => s === 'published')).toHaveLength(5)
    } finally {
      store2.close()
    }
  })

  it(`throws PUBLISH_LIMIT_FULL when no day within ${MAX_SCHEDULE_DAYS} days has room`, () => {
    const oneADay: PublishLimit = () => ({ perDay: 1, perWeek: 7 })
    post()
    for (let d = 1; d <= MAX_SCHEDULE_DAYS; d++) post(undefined, { publishAt: at(d, 0) })
    let err: unknown
    try {
      post({ publishLimit: oneADay })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(SlopItError)
    expect((err as SlopItError).code).toBe('PUBLISH_LIMIT_FULL')
    // Byte-identical to before host extras existed (key order included).
    expect((err as SlopItError).message).toBe(
      'This blog publishes up to 1 posts a day and 7 a week, and every day it can schedule into is full. Try again in 1 days, or delete a scheduled post to free a slot.',
    )
    expect(JSON.stringify((err as SlopItError).details)).toBe(
      JSON.stringify({ perDay: 1, perWeek: 7, retryAfterDays: 1 }),
    )
    expect(listPosts(store, blogId, { status: 'draft' })).toHaveLength(MAX_SCHEDULE_DAYS)
  })

  it('publishDuePosts reschedules a due post over the limit instead of publishing it', () => {
    // Seven posts scheduled for later today before any limit existed.
    for (let i = 0; i < 7; i++) post(undefined, { publishAt: at(0, 12) })
    vi.setSystemTime(Date.parse(at(0, 12)) + 60_000)
    const res = publishDuePosts(store, () => renderer, limit)
    expect(res.published).toHaveLength(5)
    expect(res.failed).toEqual([])
    expect(res.rescheduled).toHaveLength(2)
    for (const r of res.rescheduled) {
      expect(r.publishAt).toBe(new Date(Date.parse(at(0, 12)) + 60_000 + DAY).toISOString())
      const p = getPost(store, blogId, r.slug)
      expect(p.status).toBe('draft')
      expect(p.publishAt).toBe(r.publishAt)
    }
    expect(listPosts(store, blogId)).toHaveLength(5)
  })

  it('publishDuePosts: every day full is a retryable reschedule, not a failure', () => {
    const oneADay: PublishLimit = () => ({ perDay: 1, perWeek: 7 })
    // A post due in half an hour, then every day from today to the horizon taken.
    const due = post(undefined, { publishAt: at(0, 11) })
    post()
    for (let d = 1; d <= MAX_SCHEDULE_DAYS; d++) post(undefined, { publishAt: at(d, 0) })
    vi.setSystemTime(Date.parse(at(0, 11)) + 60_000)
    const errSpy = vi.spyOn(console, 'error')
    const res = publishDuePosts(store, () => renderer, { publishLimit: oneADay })
    expect(errSpy).not.toHaveBeenCalled()
    errSpy.mockRestore()
    expect(res.published).toEqual([])
    expect(res.failed).toEqual([])
    expect(res.rescheduled).toEqual([
      { blogId, slug: due.post.slug, publishAt: at(0, 11), retryAfterDays: 1 },
    ])
    const p = getPost(store, blogId, due.post.slug)
    expect(p.status).toBe('draft')
    expect(p.publishAt).toBe(at(0, 11))
    // Still due, so the next run retries it: same outcome while nothing frees up.
    expect(publishDuePosts(store, () => renderer, { publishLimit: oneADay }).rescheduled).toEqual(
      res.rescheduled,
    )
  })

  it('updatePost: publishing a draft over the limit schedules it', () => {
    const draft = post(limit, { status: 'draft' })
    expect(draft.limited).toBeUndefined()
    for (let i = 0; i < 5; i++) post(limit)
    const r = updatePost(store, renderer, blogId, draft.post.slug, { status: 'published' }, limit)
    expect(r.post.status).toBe('draft')
    expect(r.post.publishAt).toBe(at(1))
    expect(r.postUrl).toBeUndefined()
    expect(r.limited?.publishAt).toBe(at(1))
  })

  it('updatePost: setting publishAt on a full day moves it; re-saving its own slot does not', () => {
    for (let i = 0; i < 4; i++) post(limit, { publishAt: at(1, 9) })
    const mine = post(limit, { publishAt: at(1, 9) })
    // Rescheduling within the same day: the post's own slot is not counted.
    const same = updatePost(
      store,
      renderer,
      blogId,
      mine.post.slug,
      { publishAt: at(1, 18) },
      limit,
    )
    expect(same.post.publishAt).toBe(at(1, 18))
    expect(same.limited).toBeUndefined()
    const d = post(limit, { status: 'draft' })
    const moved = updatePost(store, renderer, blogId, d.post.slug, { publishAt: at(1, 7) }, limit)
    expect(moved.post.publishAt).toBe(at(2, 7))
    expect(moved.limited).toBeDefined()
  })

  it('no publishLimit, or a limit returning null: behaviour is unchanged', () => {
    for (let i = 0; i < 12; i++) {
      const r = post(i % 2 === 0 ? undefined : { publishLimit: () => null })
      expect(r.post.status).toBe('published')
      expect(r.limited).toBeUndefined()
      expect(Object.keys(r).sort()).toEqual(['post', 'postUrl'])
    }
    for (let i = 0; i < 3; i++) post(undefined, { publishAt: at(0, 12) })
    vi.setSystemTime(Date.parse(at(0, 12)) + 1)
    expect(publishDuePosts(store, () => renderer)).toEqual({
      published: expect.any(Array) as unknown,
      failed: [],
      rescheduled: [],
    })
    expect(listPosts(store, blogId)).toHaveLength(15)
  })

  it('rejects a host limit that could never have room', () => {
    expect(() => post({ publishLimit: () => ({ perDay: 0, perWeek: 5 }) })).toThrow(/perDay/)
  })

  it('REST create and patch responses carry `limited`', async () => {
    const app = createApiRouter({
      store,
      rendererFor: () => renderer,
      baseUrl: 'https://api.example',
      publishLimit: FIVE_25,
    })
    const key = createApiKey(store, blogId).apiKey
    const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
    const d = post(limit, { status: 'draft', slug: 'waiting' })
    void d
    for (let i = 0; i < 5; i++) post(limit)
    const created = await app.request(`/blogs/${blogId}/posts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Over', body: 'Body.' }),
    })
    expect(created.status).toBe(200)
    const cb = (await created.json()) as Record<string, unknown>
    expect(cb.post_url).toBeUndefined()
    expect(cb.limited).toMatchObject({ perDay: 5, perWeek: 25, publishAt: at(1) })
    const patched = await app.request(`/blogs/${blogId}/posts/waiting`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'published' }),
    })
    const pb = (await patched.json()) as Record<string, unknown>
    expect(pb.limited).toMatchObject({ publishAt: at(1) })
  })

  it('REST signup: the first post obeys the owner-wide limit', async () => {
    for (let i = 0; i < 5; i++) post(limit)
    const app = createApiRouter({
      store,
      rendererFor: () => renderer,
      baseUrl: 'https://api.example',
      publishLimit: FIVE_25,
    })
    const res = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'second-blog',
        email: 'owner@example.com',
        post: { title: 'First', body: 'Body.' },
      }),
    })
    const body = (await res.json()) as Record<string, unknown>
    expect(body.post_url).toBeUndefined()
    expect(body.limited).toMatchObject({ publishAt: at(1) })
  })

  it('MCP create_post and update_post results carry `limited`', async () => {
    const server = createMcpServer({
      store,
      rendererFor: () => renderer,
      baseUrl: 'https://api.example',
      publishLimit: FIVE_25,
    })
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    await server.connect(serverT)
    const client = new Client({ name: 'test', version: '0' }, {})
    attachAuth(clientT, createApiKey(store, blogId).apiKey)
    await client.connect(clientT)
    try {
      post(limit, { status: 'draft', slug: 'waiting' })
      for (let i = 0; i < 5; i++) post(limit)
      const created = await callTool(client, 'create_post', { title: 'Over', body: 'Body.' })
      expect(created.isError).toBeFalsy()
      const sc = created.structuredContent as Record<string, unknown>
      expect(sc.post_url).toBeUndefined()
      expect(sc.limited).toMatchObject({ perDay: 5, perWeek: 25, publishAt: at(1) })
      const updated = await callTool(client, 'update_post', {
        slug: 'waiting',
        patch: { status: 'published' },
      })
      expect(updated.isError).toBeFalsy()
      expect((updated.structuredContent as Record<string, unknown>).limited).toMatchObject({
        publishAt: at(1),
      })
    } finally {
      await client.close()
      await server.close()
    }
  })

  describe('host note and fields', () => {
    const NOTE = 'On the Agent plan this blog could publish it now.'
    const UPGRADE = { plan: 'agent', url: 'https://host.example/upgrade', why: 'More posts a day.' }
    const EXTRAS: PublishLimit = () => ({
      perDay: 5,
      perWeek: 25,
      note: NOTE,
      fields: {
        upgrade: UPGRADE,
        perDay: 999,
        reason: 'host reason',
        publishAt: 'never',
        retryAfterDays: 3,
      },
    })
    const BASE_REASON = `This blog publishes up to 5 posts a day and 25 a week, so this post is scheduled for ${at(1)}. It goes live by itself then; nothing else to do.`
    const WITH_EXTRAS = {
      perDay: 5,
      perWeek: 25,
      publishAt: at(1),
      reason: `${BASE_REASON} ${NOTE}`,
      upgrade: UPGRADE,
    }

    const restApp = (publishLimit: PublishLimit) =>
      createApiRouter({
        store,
        rendererFor: () => renderer,
        baseUrl: 'https://api.example',
        publishLimit,
      })

    it('note is appended to reason; fields are spread in after core keys, clashes dropped', () => {
      for (let i = 0; i < 5; i++) post({ publishLimit: EXTRAS })
      const r = post({ publishLimit: EXTRAS })
      expect(JSON.stringify(r.limited)).toBe(JSON.stringify(WITH_EXTRAS))
    })

    it('REST create and patch carry the note and fields', async () => {
      const app = restApp(EXTRAS)
      const headers = {
        Authorization: `Bearer ${createApiKey(store, blogId).apiKey}`,
        'Content-Type': 'application/json',
      }
      post(undefined, { status: 'draft', slug: 'waiting' })
      for (let i = 0; i < 5; i++) post()
      const created = await app.request(`/blogs/${blogId}/posts`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Over', body: 'Body.' }),
      })
      expect(created.status).toBe(200)
      expect((await created.json()) as Record<string, unknown>).toMatchObject({
        limited: WITH_EXTRAS,
      })
      const patched = await app.request(`/blogs/${blogId}/posts/waiting`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ status: 'published' }),
      })
      expect(patched.status).toBe(200)
      const pb = (await patched.json()) as { limited: Record<string, unknown> }
      expect(JSON.stringify(pb.limited)).toBe(JSON.stringify(WITH_EXTRAS))
    })

    it('MCP create_post and update_post carry the note and fields', async () => {
      const server = createMcpServer({
        store,
        rendererFor: () => renderer,
        baseUrl: 'https://api.example',
        publishLimit: EXTRAS,
      })
      const [clientT, serverT] = InMemoryTransport.createLinkedPair()
      await server.connect(serverT)
      const client = new Client({ name: 'test', version: '0' }, {})
      attachAuth(clientT, createApiKey(store, blogId).apiKey)
      await client.connect(clientT)
      try {
        post(undefined, { status: 'draft', slug: 'waiting' })
        for (let i = 0; i < 5; i++) post()
        const created = await callTool(client, 'create_post', { title: 'Over', body: 'Body.' })
        expect(created.isError).toBeFalsy()
        expect((created.structuredContent as Record<string, unknown>).limited).toEqual(WITH_EXTRAS)
        const updated = await callTool(client, 'update_post', {
          slug: 'waiting',
          patch: { status: 'published' },
        })
        expect(updated.isError).toBeFalsy()
        expect((updated.structuredContent as Record<string, unknown>).limited).toEqual(WITH_EXTRAS)
      } finally {
        await client.close()
        await server.close()
      }
    })

    it('PUBLISH_LIMIT_FULL message and details carry them (REST 429 body too)', async () => {
      const full: PublishLimit = () => ({
        perDay: 1,
        perWeek: 7,
        note: NOTE,
        // Every core name is reserved in the error details too, not only the keys it holds.
        fields: {
          upgrade: UPGRADE,
          retryAfterDays: 0,
          reason: 'host reason',
          publishAt: 'never',
          perDay: 999,
        },
      })
      post()
      for (let d = 1; d <= MAX_SCHEDULE_DAYS; d++) post(undefined, { publishAt: at(d, 0) })
      const message = `This blog publishes up to 1 posts a day and 7 a week, and every day it can schedule into is full. Try again in 1 days, or delete a scheduled post to free a slot. ${NOTE}`
      const details = { perDay: 1, perWeek: 7, retryAfterDays: 1, upgrade: UPGRADE }
      let err: unknown
      try {
        post({ publishLimit: full })
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(SlopItError)
      expect((err as SlopItError).message).toBe(message)
      expect(JSON.stringify((err as SlopItError).details)).toBe(JSON.stringify(details))
      expect((err as SlopItError).details).not.toHaveProperty('reason')
      expect((err as SlopItError).details).not.toHaveProperty('publishAt')

      const res = await restApp(full).request(`/blogs/${blogId}/posts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${createApiKey(store, blogId).apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'Over', body: 'Body.' }),
      })
      expect(res.status).toBe(429)
      expect(await res.json()).toEqual({
        error: { code: 'PUBLISH_LIMIT_FULL', message, details },
      })
    })

    it('invalid note or fields throw', () => {
      const bad = (extra: Record<string, unknown>) => () =>
        post({ publishLimit: () => ({ perDay: 5, perWeek: 25, ...extra }) })
      expect(bad({ note: '' })).toThrow(/note/)
      expect(bad({ note: '   ' })).toThrow(/note/)
      expect(bad({ note: 'Line one.\nLine two.' })).toThrow(/note/)
      expect(bad({ note: 42 })).toThrow(/note/)
      expect(bad({ fields: [1, 2] })).toThrow(/fields/)
      expect(bad({ fields: 'upgrade' })).toThrow(/fields/)
      expect(bad({ fields: null })).toThrow(/fields/)
      expect(bad({ fields: new Map() })).toThrow(/fields/)
      expect(listPosts(store, blogId)).toHaveLength(0)
    })

    it('absent extras: byte-identical `limited` on core, REST and MCP', async () => {
      const plain: PublishLimit = () => ({ perDay: 5, perWeek: 25 })
      const undef: PublishLimit = () => ({
        perDay: 5,
        perWeek: 25,
        note: undefined,
        fields: undefined,
      })
      const expected = JSON.stringify({
        perDay: 5,
        perWeek: 25,
        publishAt: at(1),
        reason: BASE_REASON,
      })
      for (const [i, limitFn] of [plain, undef].entries()) {
        // A fresh owner per run, so each run's three posts land on day 1.
        const id = createBlog(store, { name: `same-${i}`, email: `same-${i}@example.com` }).blog.id
        const key = createApiKey(store, id).apiKey
        for (let j = 0; j < 5; j++) post(undefined, {}, id)
        expect(JSON.stringify(post({ publishLimit: limitFn }, {}, id).limited)).toBe(expected)
        const res = await restApp(limitFn).request(`/blogs/${id}/posts`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `Over ${++n}`, body: 'Body.' }),
        })
        const text = await res.text()
        expect(text).toContain(`"limited":${expected}`)
        const server = createMcpServer({
          store,
          rendererFor: () => renderer,
          baseUrl: 'https://api.example',
          publishLimit: limitFn,
        })
        const [clientT, serverT] = InMemoryTransport.createLinkedPair()
        await server.connect(serverT)
        const client = new Client({ name: 'test', version: '0' }, {})
        attachAuth(clientT, key)
        await client.connect(clientT)
        try {
          const created = await callTool(client, 'create_post', {
            title: `Over ${++n}`,
            body: 'Body.',
          })
          expect(
            JSON.stringify((created.structuredContent as Record<string, unknown>).limited),
          ).toBe(expected)
        } finally {
          await client.close()
          await server.close()
        }
      }
    })
  })
})
