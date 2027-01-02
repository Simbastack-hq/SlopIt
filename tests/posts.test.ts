import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ZodError } from 'zod'
import { createStore, type Store } from '../src/db/store.js'
import { createBlog } from '../src/blogs.js'
import { SlopItError } from '../src/errors.js'
import { setFact } from '../src/facts.js'
import { shownExcerpt } from '../src/rendering/excerpt.js'
import { createRenderer, type MutationRenderer } from '../src/rendering/generator.js'
import { PostInputSchema, type Post, type PostPatchInput } from '../src/schema/index.js'
import {
  createPost,
  isPostSlugConflict,
  autoExcerpt,
  listPublishedPostsForBlog,
  getPost,
  listPosts,
  updatePost,
  deletePost,
} from '../src/posts.js'
import { publishDuePosts } from '../src/schedule.js'

describe('PostInputSchema', () => {
  it('accepts the minimum well-formed input', () => {
    const parsed = PostInputSchema.parse({
      title: 'Hello',
      body: 'Hello world',
    })
    expect(parsed.title).toBe('Hello')
    expect(parsed.body).toBe('Hello world')
    expect(parsed.status).toBe('published')
    expect(parsed.tags).toEqual([])
  })

  it('trims leading/trailing whitespace from title and body', () => {
    const parsed = PostInputSchema.parse({ title: '  Hello  ', body: '  body content  ' })
    expect(parsed.title).toBe('Hello')
    expect(parsed.body).toBe('body content')
  })

  it.each([
    ['empty title', { title: '', body: 'x' }],
    ['whitespace-only title', { title: '   ', body: 'x' }],
    ['title over 200 chars', { title: 'a'.repeat(201), body: 'x' }],
    ['empty body', { title: 'T', body: '' }],
    ['whitespace-only body', { title: 'T', body: '   ' }],
    ['slug too short (1 char)', { title: 'T', body: 'x', slug: 'a' }],
    ['slug over 100 chars', { title: 'T', body: 'x', slug: 'a'.repeat(101) }],
    ['slug with uppercase', { title: 'T', body: 'x', slug: 'Not-Valid' }],
    ['slug with underscore', { title: 'T', body: 'x', slug: 'bad_slug' }],
    ['slug with leading hyphen', { title: 'T', body: 'x', slug: '-leading' }],
    ['slug with trailing hyphen', { title: 'T', body: 'x', slug: 'trailing-' }],
    ['invalid status', { title: 'T', body: 'x', status: 'archived' }],
    ['coverImage not a URL', { title: 'T', body: 'x', coverImage: 'not-a-url' }],
    ['coverImage javascript: scheme', { title: 'T', body: 'x', coverImage: 'javascript:alert(1)' }],
    [
      'coverImage data: scheme',
      { title: 'T', body: 'x', coverImage: 'data:text/html,<script>x</script>' },
    ],
    ['seoTitle over 200 chars', { title: 'T', body: 'x', seoTitle: 'a'.repeat(201) }],
    ['seoDescription over 300 chars', { title: 'T', body: 'x', seoDescription: 'a'.repeat(301) }],
    ['author over 100 chars', { title: 'T', body: 'x', author: 'a'.repeat(101) }],
    ['excerpt over 300 chars', { title: 'T', body: 'x', excerpt: 'a'.repeat(301) }],
  ])('rejects %s', (_, input) => {
    expect(() => PostInputSchema.parse(input)).toThrow()
  })

  describe('auto-slug validation (superRefine)', () => {
    it('rejects titles that would produce empty auto-slug when slug is omitted', () => {
      expect(() => PostInputSchema.parse({ title: '!!!', body: 'x' })).toThrow()
      expect(() => PostInputSchema.parse({ title: '日本語のタイトル', body: 'x' })).toThrow()
    })

    it('accepts titles with no slug-compatible chars when caller supplies an explicit slug', () => {
      expect(() =>
        PostInputSchema.parse({
          title: '日本語のタイトル',
          body: 'x',
          slug: 'ja-title',
        }),
      ).not.toThrow()
    })
  })
})

describe('isPostSlugConflict', () => {
  function sqliteUniqueError(constraint: string): Error {
    const e = new Error(`UNIQUE constraint failed: ${constraint}`) as NodeJS.ErrnoException
    e.code = 'SQLITE_CONSTRAINT_UNIQUE'
    return e
  }

  it('is true for UNIQUE errors on posts.blog_id, posts.slug (compound key)', () => {
    expect(isPostSlugConflict(sqliteUniqueError('posts.blog_id, posts.slug'))).toBe(true)
  })

  it('is false for UNIQUE errors on other columns', () => {
    expect(isPostSlugConflict(sqliteUniqueError('posts.id'))).toBe(false)
    expect(isPostSlugConflict(sqliteUniqueError('posts.slug'))).toBe(false)
    expect(isPostSlugConflict(sqliteUniqueError('blogs.name'))).toBe(false)
    expect(isPostSlugConflict(sqliteUniqueError('blogs.id'))).toBe(false)
    expect(isPostSlugConflict(sqliteUniqueError('api_keys.key_hash'))).toBe(false)
  })

  it('is false for FK errors, plain Errors, and non-Error values', () => {
    const fkErr = new Error('FOREIGN KEY constraint failed') as NodeJS.ErrnoException
    fkErr.code = 'SQLITE_CONSTRAINT_FOREIGNKEY'
    expect(isPostSlugConflict(fkErr)).toBe(false)

    expect(
      isPostSlugConflict(new Error('UNIQUE constraint failed: posts.blog_id, posts.slug')),
    ).toBe(false)

    expect(isPostSlugConflict(null)).toBe(false)
    expect(isPostSlugConflict(undefined)).toBe(false)
    expect(isPostSlugConflict('not an error')).toBe(false)
    expect(
      isPostSlugConflict({
        code: 'SQLITE_CONSTRAINT_UNIQUE',
        message: 'posts.blog_id, posts.slug',
      }),
    ).toBe(false)
  })
})

describe('autoExcerpt', () => {
  it('strips common markdown syntax', () => {
    expect(autoExcerpt('# Heading\n\nBody here.')).toBe('Heading Body here.')
    expect(autoExcerpt('**bold** and *italic* and `code`')).toBe('bold and italic and code')
    expect(autoExcerpt('> a blockquote')).toBe('a blockquote')
    expect(autoExcerpt('- item 1\n- item 2')).toBe('item 1 item 2')
    expect(autoExcerpt('[text](url)')).toBe('text')
    expect(autoExcerpt('![alt](url)')).toBe('')
  })

  it('collapses whitespace', () => {
    expect(autoExcerpt('a   b\n\nc')).toBe('a b c')
  })

  it('truncates at ~160 chars and appends an ellipsis', () => {
    const longBody = 'word '.repeat(50)
    const excerpt = autoExcerpt(longBody)
    expect(excerpt.length).toBeLessThanOrEqual(161)
    expect(excerpt.endsWith('…')).toBe(true)
  })
})

describe('shownExcerpt', () => {
  const url = 'https://www.instagram.com/reel/DAbCdEfGhIj/?igsh=dropme'
  const body = `Notes.\n\n${url}\n\n> ${url}\n\nSee ${url} too.`

  it('drops cards from an automatic excerpt, but not the same URL in a sentence', () => {
    expect(shownExcerpt({ body, excerpt: autoExcerpt(body) })).toBe(`Notes. See ${url} too.`)
  })

  it('leaves an excerpt the author wrote as it is, URL included', () => {
    expect(shownExcerpt({ body, excerpt: `Notes. ${url}` })).toBe(`Notes. ${url}`)
  })
})

describe('listPublishedPostsForBlog', () => {
  let dir: string
  let store: Store

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns an empty array when the blog has no posts', () => {
    const { blog } = createBlog(store, {})
    expect(listPublishedPostsForBlog(store, blog.id)).toEqual([])
  })

  it('returns published posts newest-first', () => {
    const { blog } = createBlog(store, { name: 'seed' })
    const insert = store.db.prepare(
      `INSERT INTO posts (id, blog_id, slug, title, body, status, published_at)
       VALUES (?, ?, ?, ?, ?, 'published', ?)`,
    )
    insert.run('p1', blog.id, 'first', 'First', 'body1', '2025-01-01T00:00:00Z')
    insert.run('p2', blog.id, 'second', 'Second', 'body2', '2025-06-01T00:00:00Z')
    insert.run('p3', blog.id, 'third', 'Third', 'body3', '2025-03-01T00:00:00Z')

    const posts = listPublishedPostsForBlog(store, blog.id)
    expect(posts.map((p) => p.slug)).toEqual(['second', 'third', 'first'])
  })

  it('excludes drafts', () => {
    const { blog } = createBlog(store, { name: 'seed' })
    const insert = store.db.prepare(
      `INSERT INTO posts (id, blog_id, slug, title, body, status, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    insert.run('p1', blog.id, 'pub', 'Pub', 'b', 'published', '2025-01-01T00:00:00Z')
    insert.run('p2', blog.id, 'draft', 'Draft', 'b', 'draft', null)

    const posts = listPublishedPostsForBlog(store, blog.id)
    expect(posts.map((p) => p.slug)).toEqual(['pub'])
  })

  it('scopes by blog_id (does not leak posts from other blogs)', () => {
    const { blog: a } = createBlog(store, { name: 'alpha' })
    const { blog: b } = createBlog(store, { name: 'beta' })
    const insert = store.db.prepare(
      `INSERT INTO posts (id, blog_id, slug, title, body, status, published_at)
       VALUES (?, ?, ?, ?, ?, 'published', ?)`,
    )
    insert.run('p1', a.id, 'a-post', 'A', 'x', '2025-01-01T00:00:00Z')
    insert.run('p2', b.id, 'b-post', 'B', 'x', '2025-02-01T00:00:00Z')

    expect(listPublishedPostsForBlog(store, a.id).map((p) => p.slug)).toEqual(['a-post'])
    expect(listPublishedPostsForBlog(store, b.id).map((p) => p.slug)).toEqual(['b-post'])
  })
})

describe('createPost', () => {
  let dir: string
  let store: Store
  let outputDir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    outputDir = join(dir, 'out')
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function newRenderer(baseUrl = 'https://test.example.com') {
    return createRenderer({ store, outputDir, baseUrl })
  }

  it('creates a published post: DB row, post file, blog index, CSS', () => {
    const { blog } = createBlog(store, { name: 'my-blog' })
    const r = newRenderer()

    const { post, postUrl } = createPost(store, r, blog.id, {
      title: 'Hello World',
      body: '# Hello\n\nBody text.',
    })

    expect(post.blogId).toBe(blog.id)
    expect(post.slug).toBe('hello-world')
    expect(post.status).toBe('published')
    expect(post.publishedAt).not.toBeNull()
    expect(post.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(post.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(postUrl).toBe('https://test.example.com/hello-world/')

    expect(existsSync(join(outputDir, blog.id, 'hello-world', 'index.html'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'index.html'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'style.css'))).toBe(true)
  })

  it('creates a draft: DB row only, no files, no postUrl', () => {
    const { blog } = createBlog(store, {})
    const r = newRenderer()

    const result = createPost(store, r, blog.id, {
      title: 'Draft post',
      body: 'Draft body',
      status: 'draft',
    })

    expect(result.post.status).toBe('draft')
    expect(result.post.publishedAt).toBeNull()
    expect(result.postUrl).toBeUndefined()

    expect(existsSync(join(outputDir, blog.id, 'draft-post'))).toBe(false)
    expect(existsSync(join(outputDir, blog.id, 'index.html'))).toBe(false)
  })

  it('honors an explicit custom slug verbatim', () => {
    const { blog } = createBlog(store, {})
    const r = newRenderer()

    const { post } = createPost(store, r, blog.id, {
      title: 'Any title',
      body: 'x',
      slug: 'custom-slug',
    })

    expect(post.slug).toBe('custom-slug')
  })

  it('auto-generates an excerpt when none is provided', () => {
    const { blog } = createBlog(store, {})
    const r = newRenderer()

    const { post } = createPost(store, r, blog.id, {
      title: 'Titled',
      body: '# Hi\n\nThis is the body content that should become an excerpt.',
    })

    expect(post.excerpt).toContain('body content')
  })

  it('rejects invalid input before the blog lookup', () => {
    // The blog is missing too: a ZodError proves validation ran before the DB.
    expect(() => createPost(store, newRenderer(), 'nonexistent', { title: '', body: 'x' })).toThrow(
      ZodError,
    )
  })

  it('throws BLOG_NOT_FOUND (with details.blogId) for a missing blog', () => {
    const r = newRenderer()
    let caught: unknown
    try {
      createPost(store, r, 'nonexistent', { title: 'T', body: 'x' })
    } catch (e) {
      caught = e
    }

    expect(caught).toBeInstanceOf(SlopItError)
    expect((caught as SlopItError).code).toBe('BLOG_NOT_FOUND')
    expect((caught as SlopItError).details).toEqual({ blogId: 'nonexistent' })
  })

  it('throws POST_SLUG_CONFLICT (with details.slug) on same-blog-same-slug', () => {
    const { blog } = createBlog(store, {})
    const r = newRenderer()
    createPost(store, r, blog.id, { title: 'First', body: 'x', slug: 'taken' })

    let caught: unknown
    try {
      createPost(store, r, blog.id, { title: 'Second', body: 'y', slug: 'taken' })
    } catch (e) {
      caught = e
    }

    expect(caught).toBeInstanceOf(SlopItError)
    expect((caught as SlopItError).code).toBe('POST_SLUG_CONFLICT')
    expect((caught as SlopItError).details).toEqual({ slug: 'taken' })
  })

  it('allows the same slug across different blogs (no cross-blog conflict)', () => {
    const { blog: a } = createBlog(store, { name: 'alpha' })
    const { blog: b } = createBlog(store, { name: 'beta' })
    const r = newRenderer()

    createPost(store, r, a.id, { title: 'T', body: 'x', slug: 'shared' })
    createPost(store, r, b.id, { title: 'T', body: 'y', slug: 'shared' })

    expect(listPublishedPostsForBlog(store, a.id).map((p) => p.slug)).toEqual(['shared'])
    expect(listPublishedPostsForBlog(store, b.id).map((p) => p.slug)).toEqual(['shared'])
  })

  it('compensates by DELETEing the row when render fails and bubbles the original error', () => {
    const { blog } = createBlog(store, {})
    const r = newRenderer()

    // Make the output path a file, so mkdirSync inside renderPost will fail
    // with ENOTDIR / EEXIST when it tries to create a directory with that name.
    writeFileSync(outputDir, 'not a dir')

    let caught: unknown
    try {
      createPost(store, r, blog.id, { title: 'T', body: 'x' })
    } catch (e) {
      caught = e
    }

    // The output path is a file, so every render — the failed publish and
    // the compensating re-render — hits the same OS error. Compensation is
    // therefore incomplete, and the contract is: say so in the thrown
    // message, keep the original OS error as `cause`, never a SlopItError.
    expect(caught).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(SlopItError)
    expect((caught as Error).message).toContain('compensation incomplete')
    const original = (caught as Error).cause as NodeJS.ErrnoException
    expect(original.code === 'ENOTDIR' || original.code === 'EEXIST').toBe(true)

    // Compensation ran: no post row remains.
    const count = store.db
      .prepare('SELECT COUNT(*) AS n FROM posts WHERE blog_id = ?')
      .get(blog.id) as { n: number }
    expect(count.n).toBe(0)
  })

  it('blog index includes the newly published post', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const r = newRenderer()
    createPost(store, r, blog.id, { title: 'First Post', body: 'x' })

    const indexHtml = readFileSync(join(outputDir, blog.id, 'index.html'), 'utf8')
    expect(indexHtml).toContain('>First Post<')
  })
})

describe('createPost — INSERT-time narrow-match branch', () => {
  let dir: string
  let store: Store
  let outputDir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    outputDir = join(dir, 'out')
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('maps an INSERT-time UNIQUE conflict to POST_SLUG_CONFLICT even when preflight missed', () => {
    const { blog } = createBlog(store, {})
    const r = createRenderer({ store, outputDir, baseUrl: 'https://test.example.com' })

    // Seed a post with slug 'race'.
    createPost(store, r, blog.id, { title: 'First', body: 'x', slug: 'race' })

    // Stub the preflight SELECT so it reports no conflict. The INSERT will
    // then hit the real UNIQUE(blog_id, slug) violation, exercising the
    // narrow-match branch inside createPost's try/catch.
    const realPrepare = store.db.prepare.bind(store.db)
    vi.spyOn(store.db, 'prepare').mockImplementation(((sql: string) => {
      if (/SELECT 1 FROM posts WHERE blog_id = \? AND slug = \?/.test(sql)) {
        return { get: () => undefined } as any
      }
      return realPrepare(sql)
    }) as any)

    let caught: unknown
    try {
      createPost(store, r, blog.id, { title: 'Second', body: 'y', slug: 'race' })
    } catch (e) {
      caught = e
    }

    expect(caught).toBeInstanceOf(SlopItError)
    expect((caught as SlopItError).code).toBe('POST_SLUG_CONFLICT')
    expect((caught as SlopItError).details).toEqual({ slug: 'race' })
  })
})

describe('createPost — compensation DELETE best-effort', () => {
  let dir: string
  let store: Store
  let outputDir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    outputDir = join(dir, 'out')
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('reports a DELETE failure during compensation alongside the original render error', () => {
    const { blog } = createBlog(store, {})
    const r = createRenderer({ store, outputDir, baseUrl: 'https://test.example.com' })

    // Force render to fail: make output a file so mkdirSync throws.
    writeFileSync(outputDir, 'not a dir')

    // Stub the DELETE prepare to throw. Other queries are unaffected.
    const realPrepare = store.db.prepare.bind(store.db)
    vi.spyOn(store.db, 'prepare').mockImplementation((sql: string) => {
      if (/DELETE FROM posts WHERE id = \?/.test(sql)) {
        throw new Error('simulated DELETE failure')
      }
      return realPrepare(sql)
    })

    let caught: unknown
    try {
      createPost(store, r, blog.id, { title: 'T', body: 'x' })
    } catch (e) {
      caught = e
    }

    // An incomplete compensation is loud: the thrown message carries the
    // DELETE failure, and the original render error rides along as `cause`.
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain('compensation incomplete')
    expect((caught as Error).message).toContain('simulated DELETE failure')
    expect((caught as Error).cause).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(SlopItError)
  })
})

describe('getPost', () => {
  let dir: string
  let store: Store
  let renderer: ReturnType<typeof createRenderer>
  let blogId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-getpost-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    renderer = createRenderer({ store, outputDir: join(dir, 'out'), baseUrl: 'https://b.example' })
    blogId = createBlog(store, { name: 'test-blog' }).blog.id
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns a post by blog+slug', () => {
    const { post } = createPost(store, renderer, blogId, { title: 'Hello', body: 'body' })
    const fetched = getPost(store, blogId, post.slug)
    expect(fetched.id).toBe(post.id)
    expect(fetched.title).toBe('Hello')
  })

  it('throws POST_NOT_FOUND for an unknown slug', () => {
    expect(() => getPost(store, blogId, 'missing')).toThrow(
      expect.objectContaining({ code: 'POST_NOT_FOUND', details: { blogId, slug: 'missing' } }),
    )
  })

  it('throws POST_NOT_FOUND when slug exists in another blog only', () => {
    const other = createBlog(store, { name: 'other-blog' }).blog
    createPost(store, renderer, other.id, { title: 'Elsewhere', body: 'b', slug: 'shared' })
    expect(() => getPost(store, blogId, 'shared')).toThrow(
      expect.objectContaining({ code: 'POST_NOT_FOUND' }),
    )
  })
})

describe('listPosts', () => {
  let dir: string
  let store: Store
  let renderer: ReturnType<typeof createRenderer>
  let blogId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-listposts-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    renderer = createRenderer({ store, outputDir: join(dir, 'out'), baseUrl: 'https://b.example' })
    blogId = createBlog(store, { name: 'test-blog' }).blog.id
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('default returns published only, newest first', () => {
    createPost(store, renderer, blogId, {
      title: 'First',
      body: 'b',
      slug: 'first',
      status: 'draft',
    })
    createPost(store, renderer, blogId, { title: 'Second', body: 'b', slug: 'second' })
    createPost(store, renderer, blogId, { title: 'Third', body: 'b', slug: 'third' })
    const posts = listPosts(store, blogId)
    expect(posts.map((p) => p.slug)).toEqual(['third', 'second'])
  })

  it('status=draft returns drafts only', () => {
    createPost(store, renderer, blogId, { title: 'D1', body: 'b', slug: 'd1', status: 'draft' })
    createPost(store, renderer, blogId, { title: 'P1', body: 'b', slug: 'p1' })
    const posts = listPosts(store, blogId, { status: 'draft' })
    expect(posts.map((p) => p.slug)).toEqual(['d1'])
  })

  it('returns empty array for a blog with no matching posts', () => {
    expect(listPosts(store, blogId)).toEqual([])
    expect(listPosts(store, blogId, { status: 'draft' })).toEqual([])
  })

  it("does not leak other blogs' posts", () => {
    const other = createBlog(store, { name: 'other' }).blog
    createPost(store, renderer, other.id, { title: 'Other', body: 'b', slug: 'other-post' })
    expect(listPosts(store, blogId)).toEqual([])
  })
})

describe('updatePost', () => {
  let dir: string
  let store: Store
  let renderer: ReturnType<typeof createRenderer>
  let outDir: string
  let blogId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-update-'))
    outDir = join(dir, 'out')
    store = createStore({ dbPath: join(dir, 'test.db') })
    renderer = createRenderer({ store, outputDir: outDir, baseUrl: 'https://b.example' })
    blogId = createBlog(store, { name: 'upd-blog' }).blog.id
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('draft→draft: DB changes only, no files written', () => {
    const { post } = createPost(store, renderer, blogId, {
      title: 'T1',
      body: 'b',
      status: 'draft',
    })
    const postFile = join(outDir, blogId, post.slug, 'index.html')
    expect(existsSync(postFile)).toBe(false)
    const updated = updatePost(store, renderer, blogId, post.slug, { title: 'T2' })
    expect(updated.post.title).toBe('T2')
    expect(updated.postUrl).toBeUndefined()
    expect(existsSync(postFile)).toBe(false)
  })

  it('draft→published: writes post + index, sets published_at', () => {
    const { post } = createPost(store, renderer, blogId, {
      title: 'Hi',
      body: 'b',
      status: 'draft',
    })
    expect(post.publishedAt).toBeNull()
    const updated = updatePost(store, renderer, blogId, post.slug, { status: 'published' })
    expect(updated.post.status).toBe('published')
    expect(updated.post.publishedAt).not.toBeNull()
    expect(updated.postUrl).toBe('https://b.example/' + post.slug + '/')
    expect(existsSync(join(outDir, blogId, post.slug, 'index.html'))).toBe(true)
    expect(existsSync(join(outDir, blogId, 'index.html'))).toBe(true)
  })

  it('published→published: preserves published_at, updates updated_at', async () => {
    const { post } = createPost(store, renderer, blogId, { title: 'P', body: 'b' })
    const originalPublishedAt = post.publishedAt
    // small wait so updated_at can differ
    await new Promise((r) => setTimeout(r, 10))
    const updated = updatePost(store, renderer, blogId, post.slug, { title: 'P (edited)' })
    expect(updated.post.publishedAt).toBe(originalPublishedAt)
    expect(updated.post.updatedAt).not.toBe(post.updatedAt)
    expect(updated.post.title).toBe('P (edited)')
  })

  it('published→draft: clears published_at, deletes post files, re-renders index', () => {
    const { post } = createPost(store, renderer, blogId, { title: 'My Test', body: 'b' })
    const postDir = join(outDir, blogId, post.slug)
    const indexFile = join(outDir, blogId, 'index.html')
    expect(existsSync(join(postDir, 'index.html'))).toBe(true)
    const updated = updatePost(store, renderer, blogId, post.slug, { status: 'draft' })
    expect(updated.post.status).toBe('draft')
    expect(updated.post.publishedAt).toBeNull()
    expect(updated.postUrl).toBeUndefined()
    expect(existsSync(postDir)).toBe(false)
    expect(readFileSync(indexFile, 'utf8')).not.toContain(post.slug)
  })

  it('empty patch is a no-op (no render, returns current post)', () => {
    const { post } = createPost(store, renderer, blogId, { title: 'P', body: 'b' })
    const indexBefore = readFileSync(join(outDir, blogId, 'index.html'), 'utf8')
    const updated = updatePost(store, renderer, blogId, post.slug, {})
    expect(updated.post.title).toBe(post.title)
    expect(updated.post.updatedAt).toBe(post.updatedAt)
    const indexAfter = readFileSync(join(outDir, blogId, 'index.html'), 'utf8')
    expect(indexAfter).toBe(indexBefore)
  })

  it('throws POST_NOT_FOUND for unknown slug', () => {
    expect(() => updatePost(store, renderer, blogId, 'ghost', { title: 'x' })).toThrow(
      expect.objectContaining({ code: 'POST_NOT_FOUND' }),
    )
  })

  it('compensates on render failure (reverts UPDATE, bubbles error)', () => {
    const { post } = createPost(store, renderer, blogId, { title: 'Orig', body: 'b' })
    const spy = vi.spyOn(renderer, 'renderPost').mockImplementation(() => {
      throw new Error('synthetic render failure')
    })
    expect(() => updatePost(store, renderer, blogId, post.slug, { title: 'New' })).toThrow(
      'synthetic render failure',
    )
    spy.mockRestore()
    const row = getPost(store, blogId, post.slug)
    expect(row.title).toBe('Orig') // reverted
  })
})

describe('deletePost', () => {
  let dir: string
  let store: Store
  let renderer: ReturnType<typeof createRenderer>
  let outDir: string
  let blogId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-delete-'))
    outDir = join(dir, 'out')
    store = createStore({ dbPath: join(dir, 'test.db') })
    renderer = createRenderer({ store, outputDir: outDir, baseUrl: 'https://b.example' })
    blogId = createBlog(store, { name: 'del-blog' }).blog.id
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('deletes published post row + files; index omits it; returns {deleted:true}', () => {
    const { post } = createPost(store, renderer, blogId, { title: 'Gone', body: 'b' })
    const postDir = join(outDir, blogId, post.slug)
    const indexFile = join(outDir, blogId, 'index.html')
    expect(existsSync(postDir)).toBe(true)

    const result = deletePost(store, renderer, blogId, post.slug)
    expect(result).toEqual({ deleted: true })

    expect(() => getPost(store, blogId, post.slug)).toThrow(
      expect.objectContaining({ code: 'POST_NOT_FOUND' }),
    )
    expect(existsSync(postDir)).toBe(false)
    expect(readFileSync(indexFile, 'utf8')).not.toContain(post.slug)
  })

  it('deletes draft post: row gone, no files to clean up', () => {
    const { post } = createPost(store, renderer, blogId, {
      title: 'Draft',
      body: 'b',
      status: 'draft',
    })
    const result = deletePost(store, renderer, blogId, post.slug)
    expect(result).toEqual({ deleted: true })
    expect(() => getPost(store, blogId, post.slug)).toThrow(
      expect.objectContaining({ code: 'POST_NOT_FOUND' }),
    )
  })

  it('throws POST_NOT_FOUND for unknown slug', () => {
    expect(() => deletePost(store, renderer, blogId, 'ghost')).toThrow(
      expect.objectContaining({ code: 'POST_NOT_FOUND' }),
    )
  })

  it('throws BLOG_NOT_FOUND for unknown blog', () => {
    expect(() => deletePost(store, renderer, 'nope', 'x')).toThrow(
      expect.objectContaining({ code: 'BLOG_NOT_FOUND' }),
    )
  })

  it('on render failure: row still deleted, original error bubbles', () => {
    const { post } = createPost(store, renderer, blogId, { title: 'T', body: 'b' })
    const spy = vi.spyOn(renderer, 'renderBlog').mockImplementation(() => {
      throw new Error('synthetic renderBlog failure')
    })
    expect(() => deletePost(store, renderer, blogId, post.slug)).toThrow(
      'synthetic renderBlog failure',
    )
    spy.mockRestore()
    // Weakened invariant: row is gone; stale index possible but re-render clears it
    expect(() => getPost(store, blogId, post.slug)).toThrow(
      expect.objectContaining({ code: 'POST_NOT_FOUND' }),
    )
  })
})

describe('a post another process changes or replaces during a write', () => {
  let dir: string
  let outDir: string
  let store: Store
  let other: Store
  let renderer: MutationRenderer
  let otherRenderer: MutationRenderer
  let blogId: string
  let oldId: string
  /** The post whose tool is approved, and so shown. */
  let approvedId: string | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-replaced-'))
    outDir = join(dir, 'out')
    store = createStore({ dbPath: join(dir, 'test.db') })
    other = createStore({ dbPath: join(dir, 'test.db') })
    const config = {
      outputDir: outDir,
      baseUrl: 'https://b.example',
      trustedAttachment: () => null,
    }
    const showsAttachment = (post: Post) => post.id === approvedId
    renderer = { ...createRenderer({ ...config, store }), showsAttachment }
    otherRenderer = { ...createRenderer({ ...config, store: other }), showsAttachment }
    approvedId = undefined
    blogId = createBlog(store, { name: 'race' }).blog.id
    oldId = createPost(store, renderer, blogId, { title: 'Tool', body: 'Old.' }).post.id
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    other.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const replace = () => {
    other.db.prepare('DELETE FROM posts WHERE id = ?').run(oldId)
    const input = { title: 'Approved', slug: 'tool', body: 'Approved.' }
    approvedId = createPost(other, otherRenderer, blogId, input).post.id
  }
  const expectApprovedIntact = () => {
    const post = getPost(store, blogId, 'tool')
    expect(post).toMatchObject({ id: approvedId, body: 'Approved.', status: 'published' })
    for (const file of ['tool/index.html', 'tool.md']) {
      expect(readFileSync(join(outDir, blogId, file), 'utf8'), file).toContain('Approved.')
    }
  }

  const expectNoFiles = () => {
    for (const file of ['tool/index.html', 'tool.md']) {
      expect(existsSync(join(outDir, blogId, file)), file).toBe(false)
    }
  }

  const edit = () => updatePost(store, renderer, blogId, 'tool', { body: 'Stale.' })
  const unpublish = () => updatePost(store, renderer, blogId, 'tool', { status: 'draft' })
  const remove = () => deletePost(store, renderer, blogId, 'tool')

  /** Runs `change` once the next write has loaded its post, before its transaction. */
  const beforeWrite = (change: () => void) => {
    const transaction = store.db.transaction.bind(store.db)
    vi.spyOn(store.db, 'transaction').mockImplementationOnce((fn) => {
      change()
      return transaction(fn)
    })
  }
  const takeDown = () => updatePost(other, otherRenderer, blogId, 'tool', { status: 'draft' })

  it.each<[string, () => unknown]>([
    ['an edit', edit],
    ['an unpublish', unpublish],
    ['a delete', remove],
  ])('%s that loaded the old post never lands on its replacement', (_, write) => {
    beforeWrite(replace)
    expect(write).toThrow(expect.objectContaining({ code: 'POST_NOT_FOUND' }))
    expectApprovedIntact()
  })

  it('an edit that loaded a live post leaves it down after a takedown', () => {
    approvedId = oldId
    beforeWrite(takeDown)
    updatePost(store, renderer, blogId, 'tool', { title: 'Stale' })
    const post = getPost(store, blogId, 'tool')
    expect(post).toMatchObject({ title: 'Stale', status: 'draft', publishedAt: null })
    expectNoFiles()
  })

  it('a write that asks for "published" is refused after a takedown', () => {
    beforeWrite(takeDown)
    expect(() =>
      updatePost(store, renderer, blogId, 'tool', { body: 'Stale.', status: 'published' }),
    ).toThrow(expect.objectContaining({ code: 'POST_NOT_FOUND' }))
    expect(getPost(store, blogId, 'tool')).toMatchObject({ body: 'Old.', status: 'draft' })
  })

  // A refused publish would also cost a scheduled post its schedule.
  it.each<['published' | 'draft', 'published' | 'draft']>([
    ['draft', 'published'],
    ['published', 'draft'],
  ])('a move from %s to %s keeps the text of an edit made since', (from, to) => {
    updatePost(store, renderer, blogId, 'tool', { status: from })
    beforeWrite(() => updatePost(other, otherRenderer, blogId, 'tool', { body: 'Newer.' }))
    updatePost(store, renderer, blogId, 'tool', { status: to })
    expect(getPost(store, blogId, 'tool')).toMatchObject({ body: 'Newer.', status: to })
  })

  it('a delete takes a post published since it was loaded off the home page', () => {
    const home = () => readFileSync(join(outDir, blogId, 'index.html'), 'utf8')
    unpublish()
    beforeWrite(() => {
      updatePost(other, otherRenderer, blogId, 'tool', { status: 'published' })
      expect(home()).toContain('tool/')
    })
    remove()
    expect(home()).not.toContain('tool/')
  })

  it.each<[string, () => void]>([
    ['a replacement', replace],
    [
      'a newer edit in the same millisecond',
      () => {
        updatePost(other, otherRenderer, blogId, 'tool', { body: 'Approved.' })
        approvedId = oldId
      },
    ],
  ])('undoing a failed edit never puts old text over %s', (_, change) => {
    vi.setSystemTime(Date.now()) // stops the clock
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(renderer, 'renderBlog').mockImplementationOnce(() => {
      change()
      throw new Error('synthetic')
    })
    expect(edit).toThrow(/^synthetic \(compensation incomplete: .*left as it is\)$/)
    expectApprovedIntact()
  })

  it('undoing a failed create never deletes a newer edit of the post', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(renderer, 'renderBlog').mockImplementationOnce(() => {
      updatePost(other, otherRenderer, blogId, 'new', { body: 'Newer.' })
      throw new Error('synthetic')
    })
    expect(() => createPost(store, renderer, blogId, { title: 'New', body: 'b' })).toThrow(
      /^synthetic \(compensation incomplete: .*left as it is\)$/,
    )
    expect(getPost(store, blogId, 'new')).toMatchObject({ body: 'Newer.', status: 'published' })
  })

  it('undoing a failed edit spares the text a tool was approved on meanwhile', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(renderer, 'renderBlog').mockImplementationOnce(() => {
      approvedId = oldId // the post's row does not change
      throw new Error('synthetic')
    })
    expect(edit).toThrow(/^synthetic \(compensation incomplete: .*left as it is\)$/)
    expect(getPost(store, blogId, 'tool')).toMatchObject({ body: 'Stale.', status: 'published' })
    expect(readFileSync(join(outDir, blogId, 'tool.md'), 'utf8')).toContain('Stale.')
  })

  /** An unpublish that fails, and can't be undone because of a newer edit. */
  const failToUnpublish = () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(renderer, 'renderBlog').mockImplementationOnce(() => {
      updatePost(other, otherRenderer, blogId, 'tool', { title: 'Newer' })
      throw new Error('synthetic')
    })
    expect(unpublish).toThrow(/^synthetic \(compensation incomplete: .*left as it is/)
    expect(getPost(store, blogId, 'tool')).toMatchObject({ title: 'Newer', status: 'draft' })
  }

  it('an unpublish that fails and stays a draft leaves no public file', () => {
    failToUnpublish()
    expectNoFiles()
  })

  it('retrying an unpublish removes files its first try could not', () => {
    vi.spyOn(renderer, 'removePostFiles').mockImplementationOnce(() => {
      throw new Error('disk')
    })
    failToUnpublish()
    expect(existsSync(join(outDir, blogId, 'tool/index.html'))).toBe(true)
    unpublish()
    expectNoFiles()
  })

  it('a render already under way never brings back a post whose delete failed to render', () => {
    let paused = false
    const slow = createRenderer({
      store: other,
      outputDir: outDir,
      baseUrl: 'https://b.example',
      trustedAttachment: () => null,
      postprocessHtml: (html) => {
        if (!paused) {
          paused = true
          vi.spyOn(renderer, 'renderBlog').mockImplementationOnce(() => {
            throw new Error('synthetic')
          })
          expect(remove).toThrow(/^synthetic$/)
          expectNoFiles()
        }
        return html
      },
    })
    slow.renderBlogPosts(blogId)
    expect(paused).toBe(true)
    expectNoFiles()
  })

  it.each<[string, () => unknown]>([
    ['an unpublish', unpublish],
    ['a delete', remove],
  ])('the file cleanup of %s spares a replacement published meanwhile', (_, write) => {
    vi.spyOn(renderer, 'renderBlogPosts').mockImplementationOnce(replace)
    write()
    expectApprovedIntact()
  })

  it.each<[string, () => unknown]>([
    ['an unpublish', unpublish],
    ['a delete', remove],
    [
      'a failed publish',
      () => {
        unpublish()
        vi.spyOn(renderer, 'renderBlog').mockImplementationOnce(() => {
          throw new Error('synthetic')
        })
        const publish = () => updatePost(store, renderer, blogId, 'tool', { status: 'published' })
        expect(publish).toThrow(/^synthetic$/)
      },
    ],
  ])('no replacement can be published during the file cleanup of %s', (_, write) => {
    other.db.pragma('busy_timeout = 0')
    const expectLocked = () => {
      expect(replace).toThrow(expect.objectContaining({ code: 'SQLITE_BUSY' }))
    }
    const html = vi.spyOn(renderer, 'removePostFiles').mockImplementation(expectLocked)
    const markdown = vi.spyOn(renderer, 'deletePostMarkdown').mockImplementation(expectLocked)
    write()
    expect(html).toHaveBeenCalled()
    expect(markdown).toHaveBeenCalled()
  })

  it.each([
    ['a target that has left the group since', { translationOf: null }],
    ['the language its target was given since', { language: 'fr' }],
  ])('undoing an adoption spares %s', (_, patch) => {
    let approved: Post | undefined
    vi.spyOn(renderer, 'renderBlog').mockImplementationOnce(() => {
      approved = updatePost(other, otherRenderer, blogId, 'tool', patch).post
      approvedId = oldId
      throw new Error('synthetic')
    })
    expect(() =>
      createPost(store, renderer, blogId, {
        title: 'Werkzeug',
        body: 'b',
        language: 'de',
        translationOf: 'tool',
      }),
    ).toThrow(/^synthetic$/)
    expect(getPost(store, blogId, 'tool')).toEqual({ ...approved, translationGroup: undefined })
  })

  const HOUR = 3_600_000
  const dueAt = new Date(Date.now() + HOUR).toISOString()
  const later = new Date(Date.now() + 48 * HOUR).toISOString()
  const now = new Date(Date.now() + 2 * HOUR)

  describe('a patch meant for a draft', () => {
    const cancel = { publishAt: null, body: 'Private.' }
    const timer = () => {
      expect(publishDuePosts(other, () => otherRenderer, { now }).published).toHaveLength(1)
    }
    const schedule = () => {
      updatePost(other, otherRenderer, blogId, 'tool', { publishAt: dueAt })
    }
    /** Runs `change` while the patch finishes a pending fact render. */
    const duringFactRender = (change: () => void) => {
      setFact(store, renderer, blogId, 'price', { value: '$1' })
      createPost(store, renderer, blogId, { title: 'Pricing', body: 'Costs {{fact:price}}.' })
      store.db
        .prepare('INSERT INTO fact_renders_pending (blog_id, since) VALUES (?, ?)')
        .run(blogId, new Date().toISOString())
      vi.spyOn(renderer, 'renderBlogPosts').mockImplementationOnce(change)
    }

    /** Sends `patch` while `change` happens, and expects only `change` to land. */
    const expectRefused = (
      patch: PostPatchInput,
      during: (change: () => void) => void,
      change: () => void,
      rendersAttachments = true,
    ) => {
      let newer: Post | undefined
      during(() => {
        change()
        newer = getPost(other, blogId, 'tool')
      })
      const using = rendersAttachments ? renderer : { ...renderer, rendersAttachments }
      expect(() => updatePost(store, using, blogId, 'tool', patch)).toThrow(
        expect.objectContaining({ code: 'POST_NOT_FOUND' }),
      )
      expect(newer).toBeDefined()
      expect(getPost(store, blogId, 'tool')).toEqual(newer)
    }

    it.each([
      { when: 'before the write', during: beforeWrite, rendersAttachments: true },
      { when: 'before it, without attachments', during: beforeWrite, rendersAttachments: false },
      { when: 'during a fact render', during: duringFactRender, rendersAttachments: true },
    ])('never edits the post the timer published $when', ({ during, rendersAttachments }) => {
      updatePost(store, renderer, blogId, 'tool', { status: 'draft', publishAt: dueAt })
      expectRefused(cancel, during, timer, rendersAttachments)
      for (const file of ['tool/index.html', 'tool.md']) {
        const content = readFileSync(join(outDir, blogId, file), 'utf8')
        expect(content, file).toContain('Old.')
        expect(content, file).not.toContain('Private.')
      }
    })

    it('never publishes a replacement draft under the same slug', () => {
      unpublish()
      expectRefused({ status: 'published' }, duringFactRender, () => {
        other.db.prepare('DELETE FROM posts WHERE id = ?').run(oldId)
        createPost(other, otherRenderer, blogId, {
          title: 'Replacement',
          slug: 'tool',
          body: 'Private.',
          status: 'draft',
        })
      })
    })

    it('never rides on a schedule set since', () => {
      unpublish()
      expectRefused({ body: 'Private.' }, beforeWrite, schedule)
    })

    it('still takes the post down when it says status "draft"', () => {
      updatePost(store, renderer, blogId, 'tool', { status: 'draft', publishAt: dueAt })
      beforeWrite(timer)
      updatePost(store, renderer, blogId, 'tool', { ...cancel, status: 'draft' })
      const post = getPost(store, blogId, 'tool')
      expect(post).toMatchObject({ body: 'Private.', status: 'draft', publishedAt: null })
      expectNoFiles()
    })
  })

  describe.each<[string, () => Post]>([
    [
      'rescheduled',
      () => {
        const patch = { status: 'draft', publishAt: later } as const
        return updatePost(other, otherRenderer, blogId, 'tool', patch).post
      },
    ],
    [
      // The same time, so only the post ID tells the two apart.
      'replaced by a post due at the same time',
      () => {
        other.db.prepare('DELETE FROM posts WHERE id = ?').run(oldId)
        const input = { title: 'New', slug: 'tool', body: 'New.', publishAt: dueAt }
        return createPost(other, otherRenderer, blogId, input).post
      },
    ],
  ])('a due post %s during the run', (_, change) => {
    let changed: Post | undefined

    beforeEach(() => {
      updatePost(store, renderer, blogId, 'tool', { status: 'draft', publishAt: dueAt })
      changed = undefined
    })

    it.each([
      { when: 'before it is loaded', loaded: false, rendersAttachments: true },
      { when: 'before its write', loaded: true, rendersAttachments: true },
      { when: 'before its write, without attachments', loaded: true, rendersAttachments: false },
    ])('stays as it is: $when', ({ loaded, rendersAttachments }) => {
      const apply = () => {
        changed = change()
      }
      if (loaded) beforeWrite(apply)
      const rendererFor = () => {
        if (!loaded) apply()
        return { ...renderer, rendersAttachments }
      }
      const result = publishDuePosts(store, rendererFor, { now })
      expect(result).toEqual({ published: [], failed: [], rescheduled: [] })
      expect(changed).toBeDefined()
      expect(getPost(store, blogId, 'tool')).toEqual(changed)
      expect(existsSync(join(outDir, blogId, 'tool/index.html'))).toBe(false)
    })

    it('keeps its schedule when the publish then fails', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(renderer, 'renderBlog').mockImplementationOnce(() => {
        changed = change()
        throw new Error('synthetic')
      })
      expect(publishDuePosts(store, () => renderer, { now }).failed).toHaveLength(1)
      expect(changed).toBeDefined()
      expect(getPost(store, blogId, 'tool')).toEqual(changed)
    })
  })
})
