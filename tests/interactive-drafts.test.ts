import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApiRouter } from '../src/api/index.js'
import { createApiKey, createBlog } from '../src/blogs.js'
import { createStore, type Store } from '../src/db/store.js'
import { setFact } from '../src/facts.js'
import type { InteractiveDraftsConfig } from '../src/interactive/draft-api.js'
import {
  createDraftService,
  currentArticleRevision,
  DraftError,
  type DraftGrant,
  type DraftReceipt,
} from '../src/interactive/drafts.js'
import { createMcpServer } from '../src/mcp/server.js'
import { createPost, deletePost, updatePost } from '../src/posts.js'
import type { MutationRenderer } from '../src/rendering/generator.js'
import { attachAuth } from './mcp/helpers.js'

type Row = Record<string, unknown>

const noop = () => {}
const renderer: MutationRenderer = {
  baseUrl: 'https://blog.example/',
  renderPost: noop,
  renderBlog: noop,
  renderBlogPosts: noop,
  pruneLanguageHomes: noop,
  removePostFiles: noop,
  mediaDir: () => '',
  renderPostMarkdown: noop,
  deletePostMarkdown: noop,
  renderManifests: noop,
}

const VERSIONS = { engine: 'engine-1', renderer: 'renderer-1', fallback: 'fallback-1' }

const ATTACHMENT = {
  version: 1,
  title: 'Doubling',
  summary: 'Doubles a made-up number.',
  asOf: '2026-12-27',
  assumptions: ['All figures are made up.'],
  inputs: [{ label: 'Count', unit: 'items', min: 0, max: 10, step: 1, initial: 1 }],
  outputs: [{ label: 'Double', unit: 'items', view: 'number', decimals: 0 }],
  diagram: null,
  // No receipt or error may contain "mul x0".
  program: 'mul x0 2\nreturn r0',
  examples: [
    { xs: [1], ys: [2] },
    { xs: [10], ys: [20] },
  ],
}
const TEXT = JSON.stringify(ATTACHMENT)
const OTHER_TEXT = JSON.stringify({ ...ATTACHMENT, program: ATTACHMENT.program + ' ' })

describe('interactive drafts', () => {
  let store: Store
  let blogId: string
  let postId: string
  /** What the host's authority says about the target it is asked about. */
  let grant: Partial<DraftGrant> | null

  beforeEach(() => {
    store = createStore({ dbPath: ':memory:' })
    blogId = createBlog(store, { name: 'blog-a' }).blog.id
    postId = addPost(blogId, 'post-one')
    grant = {}
  })

  afterEach(() => store.close())

  function addPost(blog: string, slug: string, status: 'draft' | 'published' = 'published') {
    return createPost(store, renderer, blog, { title: slug, slug, body: 'Body', status }).post.id
  }

  const service = (versions = VERSIONS) =>
    createDraftService({
      store,
      versions,
      maxBytes: 65_536,
      maxDraftsPerPost: 10,
      authority: (_credential, { blogId, postId }) =>
        grant && {
          action: 'draft:write',
          blogId,
          postId,
          ownerId: 'owner-a',
          isPublic: true,
          ...grant,
        },
    })

  const request = (changes: Record<string, unknown> = {}) => ({
    blogId,
    postId,
    articleRevision: currentArticleRevision(store, blogId, postId),
    expectedRevision: 0,
    idempotencyKey: 'key-1',
    attachment: TEXT,
    ...changes,
  })

  const save = (changes?: Record<string, unknown>) =>
    service().saveDraft('credential', request(changes))

  function refusal(run: () => unknown): DraftError {
    try {
      run()
    } catch (error) {
      if (error instanceof DraftError) return error
      throw error
    }
    throw new Error('expected a DraftError')
  }

  const rows = () =>
    store.db.prepare('SELECT * FROM interactive_drafts ORDER BY revision').all() as Row[]

  it('stores one bound draft, whether the attachment arrives as bytes or text', () => {
    const first = save({ attachment: new TextEncoder().encode(TEXT) })
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(ATTACHMENT).reverse()))
    expect(save({ attachment: reordered })).toEqual({ receipt: first.receipt, replayed: true })

    expect(first).toMatchObject({
      replayed: false,
      receipt: { state: 'draft', blogId, postId, revision: 1, versions: VERSIONS },
    })
    expect(JSON.stringify(first)).not.toContain('mul x0')
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toMatchObject({ owner_id: 'owner-a', blog_id: blogId, post_id: postId })
    expect(JSON.parse(rows()[0].manifest as string)).toEqual(ATTACHMENT)
  })

  it('answers every denied target the same way and saves nothing', () => {
    const otherBlog = createBlog(store, { name: 'blog-b' }).blog.id
    const cases: [string, Partial<DraftGrant> | null, Record<string, unknown>][] = [
      ['no grant', null, {}],
      ['a grant for another action', { action: 'draft:read' }, {}],
      ['a grant for another blog', { blogId: otherBlog }, {}],
      ['a grant for another post', { postId: 'other' }, {}],
      ['a private blog', { isPublic: false }, {}],
      ['an unknown owner', { ownerId: undefined }, {}],
      ['a post of another blog', {}, { postId: addPost(otherBlog, 'post-b') }],
      ['an unpublished post', {}, { postId: addPost(blogId, 'unpublished', 'draft') }],
      ['a missing post', {}, { postId: 'missing' }],
    ]
    const messages = cases.map(([name, answer, changes]) => {
      grant = answer
      const error = refusal(() => save({ articleRevision: 'any', ...changes }))
      expect(error.code, name).toBe('not_found')
      return error.message
    })
    expect(new Set(messages).size).toBe(1)
    expect(rows()).toEqual([])
  })

  it('refuses owner, visibility and approval claims in the request', () => {
    for (const claim of [{ ownerId: 'owner-a' }, { isPublic: true }, { state: 'approved' }]) {
      expect(refusal(() => save(claim)).code).toBe('invalid_request')
    }
    expect(rows()).toEqual([])
  })

  it('replays the original receipt after later edits, but only while access lasts', () => {
    const original = request()
    const { receipt } = save()
    save({ expectedRevision: 1, idempotencyKey: 'key-2' })
    updatePost(store, renderer, blogId, 'post-one', { body: 'Edited' })

    const upgraded = service({ ...VERSIONS, engine: 'engine-2' })
    expect(upgraded.saveDraft('credential', original)).toEqual({ receipt, replayed: true })
    expect(rows()).toHaveLength(2)

    grant = { isPublic: false }
    expect(refusal(() => save(original)).code).toBe('not_found')
    grant = {}
    updatePost(store, renderer, blogId, 'post-one', { status: 'draft' })
    expect(refusal(() => save(original)).code).toBe('not_found')
  })

  it('refuses a reused key for a different request, per owner', () => {
    save()
    const changes = [
      { postId: addPost(blogId, 'post-two') },
      { articleRevision: 'other' },
      { expectedRevision: 1 },
      { attachment: OTHER_TEXT },
    ]
    for (const change of changes) {
      expect(refusal(() => save(change)).code).toBe('idempotency_mismatch')
    }
    expect(rows()).toHaveLength(1)

    grant = { ownerId: 'owner-new' }
    expect(save({ expectedRevision: 1 }).replayed).toBe(false)
  })

  it('refuses stale drafts and stale articles, including a changed live fact', () => {
    setFact(store, renderer, blogId, 'price', { value: '5' })
    updatePost(store, renderer, blogId, 'post-one', { body: 'Costs {{fact:price}}.' })
    const { articleRevision } = request()
    save()
    expect(refusal(() => save({ idempotencyKey: 'key-2' })).code).toBe('draft_changed')

    const next = { idempotencyKey: 'key-3', expectedRevision: 1, articleRevision }
    setFact(store, renderer, blogId, 'price', { value: '6' })
    expect(refusal(() => save(next)).code).toBe('article_changed')

    const beforeEdit = { ...next, articleRevision: request().articleRevision }
    updatePost(store, renderer, blogId, 'post-one', { title: 'New title' })
    expect(refusal(() => save(beforeEdit)).code).toBe('article_changed')
    expect(rows()).toHaveLength(1)
  })

  it('keeps the article revision when a failed edit is undone, but not when a time moves', () => {
    const setTime = (column: string, value: string) =>
      store.db.prepare(`UPDATE posts SET ${column} = ? WHERE id = ?`).run(value, postId)
    // SQLite's own form, as its column defaults write it.
    const stored = '2026-10-21 00:00:53'
    setTime('published_at', stored)
    setTime('updated_at', stored)
    const { articleRevision } = save().receipt

    let renders = 0
    const failsLateOnce: MutationRenderer = {
      ...renderer,
      pruneLanguageHomes: () => {
        renders += 1
        if (renders === 1) throw new Error('late failure')
      },
    }
    const edit = () => updatePost(store, failsLateOnce, blogId, 'post-one', { title: 'Undone' })
    expect(edit).toThrow('late failure')
    const second = save({ articleRevision, expectedRevision: 1, idempotencyKey: 'key-2' })
    expect(second.receipt.revision).toBe(2)

    const next = { articleRevision, expectedRevision: 2, idempotencyKey: 'key-3' }
    for (const column of ['published_at', 'updated_at']) {
      setTime(column, '2026-10-21T00:00:53.001Z')
      expect(refusal(() => save(next)).code, column).toBe('article_changed')
      setTime(column, stored)
    }
  })

  it.each<[string, (r: MutationRenderer) => unknown]>([
    ['edit', (r) => updatePost(store, r, blogId, 'post-one', { title: 'New title' })],
    ['new post', (r) => createPost(store, r, blogId, { title: 'New', slug: 'new', body: 'Body' })],
  ])('a failed %s is not undone once a draft was saved on it', (_, write) => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(noop)
    const receipts: DraftReceipt[] = []
    const failsOnce: MutationRenderer = {
      ...renderer,
      renderBlog: () => {
        if (receipts.length > 0) return
        const newest = store.db.prepare('SELECT id FROM posts ORDER BY rowid DESC').pluck()
        const id = newest.get() as string
        const articleRevision = currentArticleRevision(store, blogId, id)
        receipts.push(save({ postId: id, articleRevision }).receipt)
        throw new Error('synthetic')
      },
    }
    expect(() => write(failsOnce)).toThrow(/^synthetic \(compensation incomplete: /)
    quiet.mockRestore()

    const [receipt] = receipts
    expect(rows()).toMatchObject([{ version_id: receipt.versionId, post_id: receipt.postId }])
    // Still the article the receipt names, so the draft can be reviewed.
    expect(currentArticleRevision(store, blogId, receipt.postId)).toBe(receipt.articleRevision)
  })

  it('binds the version to the owner, attachment, article and each pinned version', () => {
    // Each differs from the first in one way only.
    const bindings: {
      ownerId?: string
      versions?: Partial<typeof VERSIONS>
      attachment?: string
      body?: string
    }[] = [
      {},
      {},
      { ownerId: 'owner-b' },
      { versions: { engine: 'engine-2' } },
      { versions: { renderer: 'renderer-2' } },
      { versions: { fallback: 'fallback-2' } },
      { attachment: OTHER_TEXT },
      // Last, because the edit stays in place.
      { body: 'Edited' },
    ]
    const ids = bindings.map((binding, index) => {
      const { ownerId = 'owner-a', versions, attachment = TEXT, body } = binding
      grant = { ownerId }
      if (body !== undefined) updatePost(store, renderer, blogId, 'post-one', { body })
      const input = request({
        attachment,
        expectedRevision: index,
        idempotencyKey: `key-${index}`,
      })
      const drafts = service({ ...VERSIONS, ...versions })
      return drafts.saveDraft('credential', input).receipt.versionId
    })
    // Only the repeated binding shares a version.
    expect(ids[1]).toBe(ids[0])
    expect(new Set(ids).size).toBe(bindings.length - 1)
  })

  it('rolls back a failed save, hides the cause and allows a retry', () => {
    store.db.exec(`CREATE TRIGGER fail_late AFTER INSERT ON interactive_drafts
      BEGIN SELECT RAISE(ABORT, 'secret'); END`)
    const error = refusal(() => save())
    expect(error.code).toBe('unavailable')
    expect(error.cause).toBeUndefined()
    expect(error.message).not.toContain('secret')
    expect(rows()).toEqual([])

    store.db.exec('DROP TRIGGER fail_late')
    expect(save()).toMatchObject({ replayed: false, receipt: { revision: 1 } })
  })

  it('enforces immutable, unique drafts in the database and deletes them with the post', () => {
    save()
    expect(() => store.db.exec('UPDATE interactive_drafts SET revision = 2')).toThrow(/immutable/)

    const copyWith = (changes: Record<string, unknown>) => {
      const row = { ...rows()[0], ...changes }
      const columns = Object.keys(row)
      return store.db
        .prepare(
          `INSERT INTO interactive_drafts (${columns.join(', ')})
           VALUES (${columns.map((c) => `@${c}`).join(', ')})`,
        )
        .run(row)
    }
    expect(() => copyWith({ idempotency_key: 'key-2' })).toThrow(/UNIQUE/)
    expect(() => copyWith({ revision: 2 })).toThrow(/UNIQUE/)
    expect(() => copyWith({ post_id: 'missing', idempotency_key: 'key-2' })).toThrow(/FOREIGN KEY/)

    deletePost(store, renderer, blogId, 'post-one')
    expect(rows()).toEqual([])
  })
})

describe('interactive drafts over REST and MCP', () => {
  const MAX_BYTES = 2_000
  let store: Store
  let blogId: string
  let apiKey: string
  let allowed: boolean
  let interactiveDrafts: InteractiveDraftsConfig
  let clients: Client[]

  beforeEach(() => {
    store = createStore({ dbPath: ':memory:' })
    blogId = createBlog(store, { name: 'blog-a' }).blog.id
    apiKey = createApiKey(store, blogId).apiKey
    createPost(store, renderer, blogId, { title: 'Post', slug: 'post-one', body: 'Body' })
    allowed = true
    clients = []
    interactiveDrafts = {
      versions: VERSIONS,
      maxBytes: MAX_BYTES,
      maxDraftsPerPost: 1,
      authority: (credential, target) =>
        allowed && credential === apiKey ? { ...target, ownerId: 'owner', isPublic: true } : null,
    }
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const client of clients) await client.close()
    store.close()
  })

  const base = () => ({ store, rendererFor: () => renderer, baseUrl: 'https://api.example' })
  const path = () => `/blogs/${blogId}/posts/post-one/interactive-drafts`

  async function connect(config: Parameters<typeof createMcpServer>[0]): Promise<Client> {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    await createMcpServer(config).connect(serverT)
    const client = new Client({ name: 'test', version: '0' }, {})
    attachAuth(clientT, apiKey)
    await client.connect(clientT)
    // Primes output validation: callTool() throws if a result breaks its schema.
    await client.listTools()
    clients.push(client)
    return client
  }

  /** One opted-in host serving both transports, and helpers to call each. */
  async function boot() {
    const app = createApiRouter({ ...base(), interactiveDrafts })
    const client = await connect({ ...base(), interactiveDrafts })

    const http = async (url: string, init: Row = {}, key = 'key-1') => {
      const headers = { Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': key }
      const res = await app.request(url, { ...init, headers })
      return { status: res.status, body: (await res.json()) as Row }
    }
    const tool = async (name: string, args: Row) => {
      const result = await client.callTool({ name, arguments: { slug: 'post-one', ...args } })
      return result.structuredContent as Row
    }

    const { body: revisions } = await http(path())
    expect(await tool('get_interactive_revisions', {})).toEqual(revisions)

    const current = revisions.article_revision as string

    const post = (
      body: string | ReadableStream<Uint8Array>,
      { key = 'key-1', expected = 0, article = current, extra = '' } = {},
    ) => {
      const query = `article_revision=${encodeURIComponent(article)}&expected_revision=${expected}${extra}`
      return http(`${path()}?${query}`, { method: 'POST', body, duplex: 'half' }, key)
    }
    const save = (attachment: string, { key = 'key-1', expected = 0, article = current } = {}) =>
      tool('save_interactive_draft', {
        article_revision: article,
        expected_revision: expected,
        idempotency_key: key,
        attachment,
      })
    /** The same save over both transports must fail with the same body. */
    const refusedByBoth = async (
      text: string,
      options?: { key?: string; expected?: number; article?: string },
    ) => {
      const { status, body } = await post(text, options)
      expect(await save(text, options)).toEqual(body)
      return { status, error: body.error as Row }
    }
    return { revisions, http, tool, post, save, refusedByBoth }
  }

  const draftCount = () =>
    store.db.prepare('SELECT COUNT(*) FROM interactive_drafts').pluck().get() as number

  it('saves one draft that either transport can retry, even at the draft limit', async () => {
    const { revisions, post, save, refusedByBoth } = await boot()
    expect(revisions.latest_revision).toBe(0)

    const first = await post(JSON.stringify(ATTACHMENT, null, 2))
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ replayed: false, draft: { state: 'draft', revision: 1 } })
    expect(JSON.stringify(first.body)).not.toContain('mul x0')

    const replay = { draft: first.body.draft, replayed: true }
    expect(await save(TEXT)).toEqual(replay)
    expect((await post(TEXT)).body).toEqual(replay)

    const stale = await refusedByBoth(TEXT, { key: 'key-2' })
    expect(stale).toMatchObject({ status: 409, error: { code: 'DRAFT_CHANGED' } })
    const full = await refusedByBoth(TEXT, { key: 'key-2', expected: 1 })
    expect(full).toMatchObject({ status: 413, error: { code: 'DRAFT_LIMIT' } })
    const reused = await refusedByBoth(OTHER_TEXT)
    expect(reused).toMatchObject({ status: 422, error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } })
    expect(draftCount()).toBe(1)
  })

  it('answers a withdrawn grant like a missing post, whatever else is wrong', async () => {
    const { http, post, refusedByBoth } = await boot()
    expect((await post(TEXT)).status).toBe(200)

    const requests: [string, { expected?: number; article?: string }?][] = [
      [TEXT], // the saved draft must not replay either
      ['x'.repeat(MAX_BYTES + 1)],
      ['not JSON'],
      [TEXT, { expected: -1 }],
      [TEXT, { article: 'not a revision' }],
    ]
    const answers = async () => {
      const all: unknown[] = [await http(path())]
      for (const [text, options] of requests) all.push(await refusedByBoth(text, options))
      return all
    }

    allowed = false
    const forbidden = await answers()
    for (const answer of forbidden) expect(answer).toMatchObject({ status: 404 })
    deletePost(store, renderer, blogId, 'post-one')
    expect(await answers()).toEqual(forbidden)
  })

  it('refuses bad input the same way on both, without quoting it', async () => {
    const { post, refusedByBoth } = await boot()
    const invalid = await refusedByBoth(TEXT.replace('"asOf"', '"secret"'))
    expect(invalid).toMatchObject({ status: 400, error: { code: 'ATTACHMENT_INVALID' } })
    expect(JSON.stringify(invalid)).not.toMatch(/secret|mul x0/)

    const badProgram = await refusedByBoth(TEXT.replace('return r0', 'return secret'))
    expect(badProgram).toMatchObject({
      status: 400,
      error: { code: 'ATTACHMENT_INVALID', details: { field: 'program', reason: 'syntax' } },
    })
    expect(JSON.stringify(badProgram)).not.toMatch(/secret|mul x0/)

    // Under the limit in characters, over it in bytes.
    const large = 'é'.repeat(MAX_BYTES / 2 + 1)
    const tooLarge = await refusedByBoth(large)
    expect(tooLarge).toMatchObject({ status: 413, error: { code: 'ATTACHMENT_TOO_LARGE' } })

    expect((await post(TEXT, { extra: '&owner_id=owner-b' })).status).toBe(400)

    // With two faults at once, both transports report the same one.
    const badRevision = await refusedByBoth(large, { expected: -1 })
    expect(badRevision).toMatchObject({ status: 400, error: { code: 'BAD_REQUEST' } })
    deletePost(store, renderer, blogId, 'post-one')
    const noPost = await refusedByBoth(large)
    expect(noPost).toMatchObject({ status: 404, error: { code: 'POST_NOT_FOUND' } })
    expect(draftCount()).toBe(0)
  })

  it('refuses a blog the key does not own the same way everywhere, without repeating its id', async () => {
    const { http, tool } = await boot()
    const other = createBlog(store, { name: 'blog-b' }).blog.id
    const saveArgs = {
      article_revision: 'any',
      expected_revision: 0,
      idempotency_key: 'key-1',
      attachment: TEXT,
    }
    const { body: expected } = await http(`/blogs/${other}/posts/post-one/interactive-drafts`)
    expect(expected).toMatchObject({ error: { code: 'BLOG_NOT_FOUND' } })
    expect(JSON.stringify(expected)).not.toContain(other)

    // Equal answers for a real and a huge made-up id: neither is repeated.
    for (const id of [other, 'x'.repeat(5_000)]) {
      const url = `/blogs/${id}/posts/post-one/interactive-drafts`
      const denied = { status: 404, body: expected }
      expect(await http(url)).toEqual(denied)
      expect(await http(url, { method: 'POST', body: TEXT })).toEqual(denied)
      expect(await tool('get_interactive_revisions', { blog_id: id })).toEqual(expected)
      expect(await tool('save_interactive_draft', { blog_id: id, ...saveArgs })).toEqual(expected)
    }
  })

  it('holds both transports to the bounds the tool advertises', async () => {
    const { post, save, refusedByBoth } = await boot()
    const { tools } = await clients[0].listTools()
    const saveTool = tools.find(({ name }) => name === 'save_interactive_draft')
    const advertised = saveTool?.inputSchema.properties as Record<string, Row>
    expect(advertised.expected_revision).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 999_999_999,
    })
    const keyPattern = new RegExp(advertised.idempotency_key.pattern as string)

    for (const expected of [1_000_000_000, -1, 1.5]) {
      const refused = await refusedByBoth(TEXT, { expected })
      expect(refused, `${expected}`).toMatchObject({ status: 400, error: { code: 'BAD_REQUEST' } })
      expect(refused.error.message).toContain('expected_revision')
    }
    const highest = await refusedByBoth(TEXT, { expected: 999_999_999 })
    expect(highest.error.code).toBe('DRAFT_CHANGED')

    const malformed = await refusedByBoth(TEXT, { article: 'not a revision' })
    expect(malformed).toMatchObject({ status: 400, error: { code: 'BAD_REQUEST' } })
    expect(malformed.error.message).toContain('article_revision')

    for (const key of ['clé', 'k'.repeat(201)]) {
      expect(keyPattern.test(key), key).toBe(false)
      const refused = await refusedByBoth(TEXT, { key })
      expect(refused, key).toMatchObject({ status: 400, error: { code: 'BAD_REQUEST' } })
    }
    expect(draftCount()).toBe(0)

    const longest = 'k'.repeat(200)
    expect(keyPattern.test(longest)).toBe(true)
    expect((await post(TEXT, { key: longest })).status).toBe(200)
    expect(await save(TEXT, { key: longest })).toMatchObject({ replayed: true })
  })

  interface Sink {
    enqueue(chunk: Uint8Array): void
    close(): void
    error(reason: unknown): void
  }
  // highWaterMark 0: nothing is pulled until the route reads.
  const streamOf = (pull: (sink: Sink) => void, cancel?: () => void) =>
    new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })

  it('answers and logs nothing about why a body or a lookup failed, and allows a retry', async () => {
    const { post, refusedByBoth } = await boot()
    const log = vi.spyOn(console, 'error').mockImplementation(noop)
    for (const reason of [new SyntaxError('secret'), new Error('secret'), 'secret']) {
      const { status, body } = await post(streamOf((sink) => sink.error(reason)))
      expect(status).toBe(503)
      expect(body).toMatchObject({ error: { code: 'DRAFT_UNAVAILABLE' } })
      expect(JSON.stringify(body)).not.toContain('secret')
    }
    expect(draftCount()).toBe(0)
    expect((await post(TEXT)).body).toMatchObject({ replayed: false })

    store.db.exec('ALTER TABLE posts RENAME TO moved')
    const noTable = await refusedByBoth(TEXT)
    expect(noTable).toMatchObject({ status: 503, error: { code: 'DRAFT_UNAVAILABLE' } })
    expect(log).not.toHaveBeenCalled()
  })

  it('answers and logs nothing about why the first key lookup failed', async () => {
    const { http, tool, refusedByBoth } = await boot()
    const log = vi.spyOn(console, 'error').mockImplementation(noop)
    const setAnalytics = (json: string) =>
      store.db.prepare('UPDATE blogs SET analytics_json = ? WHERE id = ?').run(json, blogId)

    const faults: [string, () => unknown][] = [
      ['an unknown provider', () => setAnalytics('{"secret":{}}')],
      ['malformed JSON', () => setAnalytics('secret')],
      ['a storage error', () => store.db.exec('ALTER TABLE api_keys RENAME TO secret')],
    ]
    for (const [name, breakLookup] of faults) {
      breakLookup()
      const read = await http(path())
      expect(read.status, name).toBe(503)
      expect(read.body, name).toMatchObject({ error: { code: 'DRAFT_UNAVAILABLE' } })
      expect(JSON.stringify(read), name).not.toContain('secret')
      expect(await tool('get_interactive_revisions', {}), name).toEqual(read.body)
      expect(await refusedByBoth(TEXT), name).toEqual({ status: 503, error: read.body.error })
    }
    expect(log).not.toHaveBeenCalled()

    // Other routes and tools keep their own errors.
    const others = [(await http(`/blogs/${blogId}`)).body, await tool('get_post', {})]
    for (const body of others) expect(body).toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
  })

  it('stops reading an endless body, and re-checks the key once a body has arrived', async () => {
    const { post } = await boot()

    let pulls = 0
    const endless = streamOf(
      (sink) => {
        pulls += 1
        if (pulls > 50) sink.error(new Error('read past the limit'))
        else sink.enqueue(new Uint8Array(1_000))
      },
      () => {
        throw new Error('cancel failed')
      },
    )
    expect((await post(endless)).status).toBe(413)
    expect(pulls).toBeLessThan(10)

    // This host would still say yes: core's own check has to catch it.
    const revokedMidway = streamOf((sink) => {
      store.db.prepare('DELETE FROM api_keys').run()
      sink.enqueue(new TextEncoder().encode(TEXT))
      sink.close()
    })
    expect((await post(revokedMidway)).status).toBe(404)
    expect(draftCount()).toBe(0)
  })

  it('does not exist unless the host opts in completely', async () => {
    const app = createApiRouter(base())
    const headers = { Authorization: `Bearer ${apiKey}` }
    for (const method of ['GET', 'POST']) {
      const res = await app.request(path(), { method, headers })
      expect(res.status).toBe(404)
      expect(await res.text()).toBe('404 Not Found')
    }
    const client = await connect(base())
    const listed = JSON.stringify((await client.listTools()).tools)
    expect(listed + (client.getInstructions() ?? '')).not.toMatch(/interactive/i)

    const incomplete = { ...interactiveDrafts, authority: undefined } as never
    for (const create of [createApiRouter, createMcpServer]) {
      expect(() => create({ ...base(), interactiveDrafts: incomplete })).toThrow(/authority/)
      expect(() => create({ ...base(), interactiveDrafts, authMode: 'none' })).toThrow(/authMode/)
    }
  })
})
