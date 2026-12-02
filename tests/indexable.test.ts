import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createStore, type Store } from '../src/db/store.js'
import { createRenderer, type RendererConfig } from '../src/rendering/generator.js'
import { createBlog } from '../src/blogs.js'
import { createPost, listPublishedPostsForBlog } from '../src/posts.js'

const NOINDEX = '<meta name="robots" content="noindex" />'

/** Every file under `root`, as relative path → contents. */
function tree(root: string): Map<string, string> {
  const files = new Map<string, string>()
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else files.set(relative(root, p), readFileSync(p, 'utf8'))
    }
  }
  walk(root)
  return files
}

describe('RendererConfig.indexable', () => {
  let dir: string
  let store: Store
  let blogId: string
  let otherId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-indexable-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    const seed = createRenderer({
      store,
      outputDir: join(dir, 'seed'),
      baseUrl: 'https://b.example',
    })
    blogId = createBlog(store, { name: 'idx' }).blog.id
    otherId = createBlog(store, { name: 'other' }).blog.id
    // A multilingual blog: root home, a lang/<tag>/ home, per-language feeds.
    createPost(store, seed, blogId, { title: 'Hello', body: '# Hi\n\nBody.', slug: 'hello' })
    createPost(store, seed, blogId, { title: 'Two', body: 'Second.', tags: ['a'] })
    createPost(store, seed, blogId, {
      title: 'Hallo',
      body: 'Hallo.',
      translationOf: 'hello',
      language: 'de',
    })
    createPost(store, seed, blogId, { title: 'Draft', body: 'Not live.', status: 'draft' })
    createPost(store, seed, otherId, { title: 'Other', body: 'Other blog.' })
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** Full re-render of both blogs into a fresh dir with the given hooks. */
  const renderAll = (name: string, hooks: Partial<RendererConfig> = {}) => {
    const out = join(dir, name)
    const r = createRenderer({ store, outputDir: out, baseUrl: 'https://b.example', ...hooks })
    for (const id of [blogId, otherId]) {
      for (const p of listPublishedPostsForBlog(store, id)) r.renderPost(id, p)
      r.renderBlog(id)
      r.renderManifests(id)
      r.renderBlogPosts(id)
    }
    return tree(out)
  }

  it('true (or a host that always says yes) is byte-identical to no hook', () => {
    const none = renderAll('none')
    const yes = renderAll('yes', { indexable: () => true })
    expect(none.size).toBeGreaterThan(10)
    expect([...yes.keys()].sort()).toEqual([...none.keys()].sort())
    for (const [path, content] of none) expect(yes.get(path), path).toBe(content)
    for (const [path, content] of none) expect(content, path).not.toContain('noindex')
  })

  it('false: noindex on every HTML page, empty sitemap, no Sitemap line; the rest unchanged', () => {
    const none = renderAll('none')
    const no = renderAll('no', { indexable: (id) => id !== blogId })
    expect([...no.keys()].sort()).toEqual([...none.keys()].sort())

    const html = [...no.keys()].filter((p) => p.startsWith(blogId + '/') && p.endsWith('.html'))
    // root home, lang/de home, three post pages
    expect(html.length).toBeGreaterThanOrEqual(5)
    expect(html).toContain(`${blogId}/lang/de/index.html`)
    for (const p of html) {
      const page = no.get(p)!
      expect(page.split(NOINDEX), p).toHaveLength(2)
      expect(page.indexOf(NOINDEX), p).toBeLessThan(page.indexOf('</head>'))
      // Nothing else on the page moved.
      expect(page.replace(NOINDEX + '\n  ', ''), p).toBe(none.get(p))
    }

    expect(no.get(`${blogId}/sitemap.xml`)).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n</urlset>\n',
    )
    const robots = no.get(`${blogId}/robots.txt`)!
    expect(robots).not.toMatch(/Sitemap:/)
    expect(robots).toContain('User-agent: *\nAllow: /\n')
    expect(robots).not.toMatch(/Disallow/)
    expect(none.get(`${blogId}/robots.txt`)).toBe(
      robots + `\nSitemap: https://b.example/sitemap.xml\n`,
    )

    // Feeds, .md, llms.txt and assets: untouched. The other blog: untouched.
    for (const [path, content] of no) {
      if (path.startsWith(blogId + '/') && /\.html$|sitemap\.xml$|robots\.txt$/.test(path)) continue
      expect(content, path).toBe(none.get(path))
    }
  })

  it('the host postprocess sees the noindex page', () => {
    const seen: string[] = []
    renderAll('pp', {
      indexable: () => false,
      postprocessHtml: (html) => {
        seen.push(html)
        return html
      },
    })
    expect(seen.length).toBeGreaterThan(0)
    for (const html of seen) expect(html).toContain(NOINDEX)
  })
})
