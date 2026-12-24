import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createStore, type Store } from '../src/db/store.js'
import { createApiRouter } from '../src/api/index.js'
import { createRenderer } from '../src/rendering/generator.js'
import { createApiKey, createBlog } from '../src/blogs.js'
import { createMcpServer } from '../src/mcp/server.js'
import { PostWriteOutput, SignupOutput } from '../src/mcp/output-schemas.js'
import { generateSkillFile } from '../src/skill.js'
import { attachAuth, callTool } from './mcp/helpers.js'

type Res = Record<string, unknown> & { next_post_hint?: string }

describe('next_post_hint (first live post)', () => {
  let dir: string
  let store: Store
  let apiKey: string
  let blogId: string
  let app: ReturnType<typeof createApiRouter>

  const config = () => {
    const r = createRenderer({ store, outputDir: join(dir, 'out'), baseUrl: 'https://b.example/' })
    return { store, rendererFor: () => r, baseUrl: 'https://api.example' }
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-nextpost-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    const blog = createBlog(store, { name: 'np' }).blog
    blogId = blog.id
    apiKey = createApiKey(store, blogId).apiKey
    app = createApiRouter(config())
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const send = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await app.request(path, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    expect(res.status).toBe(200)
    return (await res.json()) as Res
  }
  const create = (body: Record<string, unknown>) => send('POST', `/blogs/${blogId}/posts`, body)

  describe('REST', () => {
    it('fires on the first live post only', async () => {
      const first = await create({ title: 'One', body: 'b', slug: 'p1' })
      expect(first.next_post_hint).toBeTypeOf('string')
      const second = await create({ title: 'Two', body: 'b', slug: 'p2' })
      expect('next_post_hint' in second).toBe(false)
    })

    it('requires consent and carries nothing from the post, key or host', async () => {
      const { next_post_hint: hint } = await create({ title: 'Zebra\n\nquartz', body: 'b' })
      expect(hint).toMatch(/ask once/i)
      expect(hint).toMatch(/only on a clear yes/i)
      expect(hint).toMatch(/silence means stop/i)
      expect(hint).toMatch(/not permission to edit or publish/i)
      expect(hint).not.toMatch(/zebra|quartz|slopit|https?:|\n/i)
      expect(hint).not.toContain(apiKey)
    })

    it('a draft gets none; publishing it later does', async () => {
      const draft = await create({ title: 'D', body: 'b', slug: 'd1', status: 'draft' })
      expect('next_post_hint' in draft).toBe(false)
      const live = await send('PATCH', `/blogs/${blogId}/posts/d1`, { status: 'published' })
      expect(live.next_post_hint).toBeTypeOf('string')
    })

    it('editing a live post gets none', async () => {
      await create({ title: 'T', body: 'b', slug: 'p1' })
      const edited = await send('PATCH', `/blogs/${blogId}/posts/p1`, { title: 'T2' })
      expect('next_post_hint' in edited).toBe(false)
    })

    it('a translation of the live post gets none', async () => {
      await create({ title: 'Hello', body: 'b', slug: 'hello', language: 'en' })
      const de = await create({
        title: 'Hallo',
        body: 'b',
        slug: 'hallo',
        language: 'de',
        translationOf: 'hello',
      })
      expect('next_post_hint' in de).toBe(false)
    })

    it('signup carries it with a live first post, not with a draft', async () => {
      const post = { title: 'Hi', body: 'b' }
      const live = await send('POST', '/signup', { post })
      expect(live.next_post_hint).toBeTypeOf('string')
      const draft = await send('POST', '/signup', { post: { ...post, status: 'draft' } })
      expect(draft.post).toBeDefined()
      expect('next_post_hint' in draft).toBe(false)
    })
  })

  describe('MCP', () => {
    it('signup, create_post and update_post carry it, and the output schemas declare it', async () => {
      const server = createMcpServer(config())
      const [clientT, serverT] = InMemoryTransport.createLinkedPair()
      await server.connect(serverT)
      const client = new Client({ name: 'test', version: '0' }, {})
      attachAuth(clientT, apiKey)
      await client.connect(clientT)
      const call = async (name: string, args: Record<string, unknown>): Promise<Res> => {
        const res = await callTool(client, name, args)
        expect(res.isError).toBeFalsy()
        return res.structuredContent as Res
      }
      try {
        const signup = await call('signup', { post: { title: 'Hi', body: 'b' } })
        expect(signup.next_post_hint).toBeTypeOf('string')

        const draft = await call('create_post', {
          title: 'Hi',
          body: 'b',
          slug: 'm1',
          status: 'draft',
        })
        expect('next_post_hint' in draft).toBe(false)
        const live = await call('update_post', { slug: 'm1', patch: { status: 'published' } })
        expect(live.next_post_hint).toBeTypeOf('string')
        const edited = await call('update_post', { slug: 'm1', patch: { title: 'Hi2' } })
        expect('next_post_hint' in edited).toBe(false)

        await call('delete_post', { slug: 'm1' })
        const created = await call('create_post', { title: 'Hi', body: 'b' })
        expect(created.next_post_hint).toBeTypeOf('string')
      } finally {
        await client.close()
        await server.close()
      }
      // The schemas are loose, so only a wrong type proves the field is declared.
      expect(SignupOutput.safeParse({ next_post_hint: 1 }).success).toBe(false)
      expect(PostWriteOutput.safeParse({ next_post_hint: 1 }).success).toBe(false)
    })
  })

  it('SKILL documents the hint with the same consent rules', () => {
    const text = generateSkillFile({ baseUrl: 'https://svc.example/api' })
    const section = text.split('## After the first post')[1].split('\n## ')[0]
    expect(section).toContain('`next_post_hint`')
    expect(section).toMatch(/only on a clear yes/i)
    expect(section).toMatch(/not permission to edit or publish/i)
  })
})
