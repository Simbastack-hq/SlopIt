import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { escapeHtml, render, loadTheme } from '../src/rendering/templates.js'
import {
  formatDate,
  renderPostList,
  renderTagList,
  renderPoweredBy,
  renderCoverImage,
  renderParentSiteLink,
  createRenderer,
} from '../src/rendering/generator.js'
import { renderMarkdown } from '../src/rendering/markdown.js'
import { createStore, type Store } from '../src/db/store.js'
import { createBlog } from '../src/blogs.js'
import { uploadMedia, uploadMediaWithVariants } from '../src/media.js'
import { createPost } from '../src/posts.js'
import type { Blog, Post } from '../src/schema/index.js'
import { noisePhoto } from './noise-image.js'

describe('escapeHtml', () => {
  it('escapes the five canonical HTML entities', () => {
    expect(escapeHtml('&')).toBe('&amp;')
    expect(escapeHtml('<')).toBe('&lt;')
    expect(escapeHtml('>')).toBe('&gt;')
    expect(escapeHtml('"')).toBe('&quot;')
    expect(escapeHtml("'")).toBe('&#39;')
  })

  it('handles a mix', () => {
    expect(escapeHtml('<script>alert("xss")</script>')).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;',
    )
  })

  it('passes through benign strings unchanged', () => {
    expect(escapeHtml('hello world')).toBe('hello world')
    expect(escapeHtml('')).toBe('')
  })

  it('escapes ampersands first (order matters)', () => {
    expect(escapeHtml('<&')).toBe('&lt;&amp;')
  })
})

describe('render', () => {
  it('substitutes {{var}} with escaped value', () => {
    expect(render('<p>{{name}}</p>', { name: '<script>' })).toBe('<p>&lt;script&gt;</p>')
  })

  it('substitutes {{{var}}} with raw (unescaped) value', () => {
    expect(render('<div>{{{html}}}</div>', { html: '<b>bold</b>' })).toBe('<div><b>bold</b></div>')
  })

  it('handles both forms in the same template', () => {
    const out = render('<p>{{text}}</p><div>{{{html}}}</div>', {
      text: '<script>',
      html: '<b>ok</b>',
    })
    expect(out).toBe('<p>&lt;script&gt;</p><div><b>ok</b></div>')
  })

  it('expands only the template, in one pass: inserted values are never re-read', () => {
    expect(
      render('<p>{{{a}}}</p><p>{{b}}</p>', { a: '{{b}} {{{missing}}}', b: '{{a}} {{nope}}' }),
    ).toBe('<p>{{b}} {{{missing}}}</p><p>{{a}} {{nope}}</p>')
  })

  it('throws when an escaped var is missing', () => {
    expect(() => render('<p>{{missing}}</p>', {})).toThrow(/missing template variable: missing/i)
  })

  it('throws when a raw var is missing', () => {
    expect(() => render('<p>{{{missing}}}</p>', {})).toThrow(/missing template variable: missing/i)
  })

  it('handles whitespace inside braces (tolerant)', () => {
    expect(render('<p>{{ name }}</p>', { name: 'Ada' })).toBe('<p>Ada</p>')
    expect(render('<p>{{{  html  }}}</p>', { html: '<b>b</b>' })).toBe('<p><b>b</b></p>')
  })

  it('supports multiple occurrences of the same var', () => {
    expect(render('{{x}}-{{x}}', { x: 'a' })).toBe('a-a')
  })

  it('does not substitute {{ three braces }}} incorrectly', () => {
    expect(render('{{{a}}}{{b}}', { a: '<x>', b: 'y' })).toBe('<x>y')
  })
})

describe('loadTheme', () => {
  it('loads the minimal theme files', () => {
    const theme = loadTheme('minimal')
    expect(theme.post.length).toBeGreaterThan(0)
    expect(theme.index.length).toBeGreaterThan(0)
    expect(theme.cssPath.endsWith('style.css')).toBe(true)
    expect(theme.faviconPath.endsWith('favicon.svg')).toBe(true)
  })

  it('post template contains expected placeholders', () => {
    const theme = loadTheme('minimal')
    expect(theme.post).toContain('{{postTitle}}')
    expect(theme.post).toContain('{{pageTitle}}')
    expect(theme.post).toContain('{{{postBody}}}')
    expect(theme.post).toContain('{{themeCssHref}}')
    expect(theme.post).toContain('{{blogHomeHref}}')
    expect(theme.post).toContain('{{{moreFrom}}}')
    expect(theme.post).toContain('{{{toc}}}')
  })

  it('index template contains expected placeholders', () => {
    const theme = loadTheme('minimal')
    expect(theme.index).toContain('{{blogName}}')
    expect(theme.index).toContain('{{{postList}}}')
    expect(theme.index).toContain('{{themeCssHref}}')
  })
})

function makePost(overrides: Partial<Post> = {}): Post {
  return {
    id: 'p1',
    blogId: 'b1',
    slug: 'hello',
    title: 'Hello',
    body: 'body',
    excerpt: undefined,
    tags: [],
    status: 'published',
    seoTitle: undefined,
    seoDescription: undefined,
    author: undefined,
    coverImage: undefined,
    publishedAt: '2025-01-15T12:00:00Z',
    createdAt: '2025-01-15T12:00:00Z',
    updatedAt: '2025-01-15T12:00:00Z',
    ...overrides,
  }
}

describe('formatDate', () => {
  it('formats an ISO string into a human-readable date (UTC-pinned)', () => {
    expect(formatDate('2025-01-15T12:00:00Z', 'en-US')).toBe('January 15, 2025')
  })

  it('is deterministic across host timezones (UTC, not local)', () => {
    expect(formatDate('2025-01-01T00:00:00Z', 'en-US')).toBe('January 1, 2025')
  })

  it('returns empty string for null', () => {
    expect(formatDate(null, 'en-US')).toBe('')
  })

  it('returns empty string for undefined', () => {
    expect(formatDate(undefined, 'en-US')).toBe('')
  })
})

describe('renderPostList', () => {
  const ROOT = 'https://b.example/'

  it('renders the empty state when given no posts', () => {
    const out = renderPostList([], 'en-US', ROOT)
    expect(out).toContain('class="empty-state"')
    expect(out).toContain('waiting for the first post')
    expect(out).toContain('Nothing here yet.')
    expect(out).not.toContain('post-item')
  })

  it('builds a post-item per post', () => {
    const out = renderPostList(
      [
        makePost({ slug: 'first', title: 'First', publishedAt: '2025-01-01T00:00:00Z' }),
        makePost({ slug: 'second', title: 'Second', publishedAt: '2025-02-01T00:00:00Z' }),
      ],
      'en-US',
      ROOT,
    )
    expect(out).toContain('<article class="post-item">')
    expect(out).toContain('href="first/"')
    expect(out).toContain('href="second/"')
    expect(out).toContain('>First<')
    expect(out).toContain('>Second<')
  })

  it('escapes post titles, excerpts, and slugs', () => {
    const evil = makePost({
      slug: 'evil',
      title: '<script>alert(1)</script>',
      excerpt: '"onerror=alert(1)"',
    })
    const out = renderPostList([evil], 'en-US', ROOT)
    expect(out).not.toContain('<script>alert(1)</script>')
    expect(out).toContain('&lt;script&gt;')
    expect(out).toContain('&quot;onerror')
  })

  it('omits excerpt paragraph when excerpt is absent', () => {
    const p = makePost({ excerpt: undefined })
    const out = renderPostList([p], 'en-US', ROOT)
    expect(out).not.toMatch(/<p[^>]*>undefined<\/p>/)
    const postItems = out.match(/<article class="post-item">[\s\S]*?<\/article>/g)
    expect(postItems).toHaveLength(1)
    expect(postItems![0]).not.toContain('<p>')
  })

  it('renders excerpt paragraph when present', () => {
    const p = makePost({ excerpt: 'A short summary.' })
    const out = renderPostList([p], 'en-US', ROOT)
    expect(out).toContain('<p>A short summary.</p>')
  })

  describe('thumbnail', () => {
    // The blog's own uploads that have smaller copies.
    const images = new Map(
      ['a.jpg', 'b.jpg', 'trip/river.jpg'].map((file) => [
        ROOT + file,
        { width: 1000, height: 500, srcset: `${ROOT}copy-480.webp 480w` },
      ]),
    )
    const list = (...posts: Post[]) => renderPostList(posts, 'en-US', ROOT, '', images)
    const tags = (html: string, name: string): string[] =>
      html.match(new RegExp(`<${name}\\b[^>]*>`, 'g')) ?? []
    const attr = (tag: string | undefined, name: string) =>
      tag?.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1]
    const thumbSrc = (post: Partial<Post>) => attr(tags(list(makePost(post)), 'img')[0], 'src')

    it('is the cover image, decorative, with its smaller copies', () => {
      const html = list(makePost({ coverImage: `${ROOT}a.jpg`, body: '![x](/b.jpg)' }))
      const imgs = tags(html, 'img')
      expect(imgs.map((img) => [attr(img, 'src'), attr(img, 'alt')])).toEqual([
        [`${ROOT}a.jpg`, ''],
      ])
      // The smaller copy only applies when it shares a <picture> with the image.
      const picture = html.match(/<picture\b[\s\S]*?<\/picture>/)?.[0] ?? ''
      expect(tags(picture, 'img')).toEqual(imgs)
      expect(tags(picture, 'source').map((source) => attr(source, 'srcset'))).toContain(
        `${ROOT}copy-480.webp 480w`,
      )
    })

    it('without a cover: the first body image, resolved against the post URL', () => {
      expect(thumbSrc({ slug: 'trip', body: 'Hi\n\n![River](river.jpg)' })).toBe(
        'https://b.example/trip/river.jpg',
      )
      expect(thumbSrc({ body: '![a](/a.jpg) ![b](/b.jpg)' })).toBe('https://b.example/a.jpg')
    })

    it.each<[string, Partial<Post>]>([
      ['no image', { body: 'Just words.' }],
      [
        'a remote cover, even above an upload',
        { coverImage: 'https://x.example/a.jpg', body: '![a](/a.jpg)' },
      ],
      ['a video', { body: 'https://youtu.be/3mlRiF-LeMc' }],
      ['an upload with no smaller copies', { coverImage: `${ROOT}old.jpg` }],
    ])('leaves the row text-only: %s', (_, post) => {
      const html = list(makePost(post))
      expect(html).toContain('href="hello/"')
      expect(html).not.toMatch(/<(?:img|picture|source)\b/)
    })

    it('escapes the src', () => {
      // Resolves to a.jpg, but is written as the author gave it.
      expect(thumbSrc({ coverImage: `${ROOT}"><script>/../a.jpg` })).toBe(
        'https://b.example/&quot;&gt;&lt;script&gt;/../a.jpg',
      )
    })

    it('loads the first three at once and the rest lazily', () => {
      const posts = [1, 2, 3, 4, 5].map((n) =>
        makePost({ slug: `p${n}`, coverImage: `${ROOT}a.jpg` }),
      )
      const imgs = list(...posts).match(/<img [^>]*>/g)!
      expect(imgs.map((img) => img.includes('loading="lazy"'))).toEqual([
        false,
        false,
        false,
        true,
        true,
      ])
    })
  })
})

describe('renderTagList', () => {
  it('returns empty string for no tags', () => {
    expect(renderTagList([])).toBe('')
  })

  it('wraps tags in a div and span-pills with # prefix', () => {
    const out = renderTagList(['ai', 'content'])
    expect(out).toContain('<div class="tags">')
    expect(out).toContain('<span>#ai</span>')
    expect(out).toContain('<span>#content</span>')
  })

  it('escapes tag text', () => {
    const out = renderTagList(['<script>'])
    expect(out).not.toContain('<script>')
    expect(out).toContain('#&lt;script&gt;')
  })
})

describe('renderPoweredBy', () => {
  it('returns a link to slopit.io', () => {
    const out = renderPoweredBy()
    expect(out).toContain('https://slopit.io')
    expect(out).toContain('Powered by')
  })
})

describe('renderParentSiteLink', () => {
  it('returns empty string when parentSiteUrl is null', () => {
    expect(renderParentSiteLink(null, 'Main site', 'ltr')).toBe('')
  })

  it('returns empty string when parentSiteUrl is undefined', () => {
    expect(renderParentSiteLink(undefined, 'Main site', 'ltr')).toBe('')
  })

  it('emits a link with a fixed "Main site" label when set', () => {
    const out = renderParentSiteLink('https://example.com', 'Main site', 'ltr')
    expect(out).toContain('<a class="parent-site"')
    expect(out).toContain('href="https://example.com"')
    expect(out).toContain('Main site &rarr;')
  })

  it('takes the label from the caller and flips the arrow for rtl pages', () => {
    expect(renderParentSiteLink('https://example.com', 'Основной сайт', 'ltr')).toContain(
      '>Основной сайт &rarr;</a>',
    )
    expect(renderParentSiteLink('https://example.com', 'الموقع الرئيسي', 'rtl')).toContain(
      '>الموقع الرئيسي &larr;</a>',
    )
    expect(renderParentSiteLink('https://example.com', '<b>x</b>', 'ltr')).toContain('&lt;b&gt;x')
  })

  it('uses the full URL verbatim as the href, label stays generic', () => {
    const out = renderParentSiteLink('https://www.example.com/about', 'Main site', 'ltr')
    expect(out).toContain('href="https://www.example.com/about"')
    expect(out).toContain('Main site &rarr;')
    expect(out).not.toContain('example.com<')
  })

  it('escapes the href when the URL contains attribute metacharacters', () => {
    // httpUrl at the schema boundary blocks most of this in practice, but
    // the renderer must still escape — we never trust input shape inside
    // the rendering layer.
    const out = renderParentSiteLink('https://example.com/?q="><script>', 'Main site', 'ltr')
    expect(out).not.toContain('"><script>')
    expect(out).toContain('&quot;')
  })

  it('drops a non-http(s) URL instead of emitting a live XSS link', () => {
    // The schema (`httpUrl`) rejects these at the write boundary, but a
    // row written before that constraint, or a corrupt write, must not
    // render as a clickable `javascript:` anchor. Degrade to no link.
    for (const url of [
      'javascript:alert(document.cookie)',
      'JavaScript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'not-a-url',
    ]) {
      expect(renderParentSiteLink(url, 'Main site', 'ltr')).toBe('')
    }
  })

  it('keeps every http(s) spelling the schema accepts (no silent drop)', () => {
    // The render guard parses with the WHATWG URL constructor, same as
    // the httpUrl schema — so a value that passed the write boundary,
    // including authority-less forms like `http:example.com`, still
    // renders rather than vanishing.
    for (const url of ['http://example.com', 'HTTP://Example.com/x', 'http:example.com']) {
      expect(renderParentSiteLink(url, 'Main site', 'ltr')).toContain('<a class="parent-site"')
    }
  })
})

describe('renderCoverImage', () => {
  it('returns empty string when coverImage is undefined', () => {
    expect(renderCoverImage(undefined, 'Title')).toBe('')
  })

  it('emits an <img> with class="cover" when coverImage is present', () => {
    const out = renderCoverImage('https://example.com/img.png', 'My Post')
    expect(out).toContain('<img class="cover"')
    expect(out).toContain('src="https://example.com/img.png"')
    expect(out).toContain('alt="My Post"')
  })

  it('escapes attribute-injection attempts in URL and alt', () => {
    const out = renderCoverImage('"><script>alert(1)</script>', '<x>')
    expect(out).not.toContain('<script>')
    expect(out).toContain('&quot;')
    expect(out).toContain('alt="&lt;x&gt;"')
  })
})

describe('renderMarkdown — HTML stripping (v1 XSS defense)', () => {
  it('strips <script> blocks entirely', () => {
    const out = renderMarkdown('<script>alert(1)</script>')
    expect(out).not.toContain('<script>')
    expect(out).not.toContain('alert(1)')
  })

  it('strips inline HTML with event handlers', () => {
    const out = renderMarkdown('Hello <img src=x onerror=alert(1)>')
    expect(out).not.toContain('onerror')
    expect(out).not.toContain('<img')
  })

  it('strips <iframe> and other embed attempts', () => {
    const out = renderMarkdown('<iframe src="evil.com"></iframe>')
    expect(out).not.toContain('<iframe')
    expect(out).not.toContain('evil.com')
  })

  it('strips mixed HTML within legitimate markdown', () => {
    const out = renderMarkdown('**bold text** <script>evil()</script> **more bold**')
    expect(out).toContain('<strong>bold text</strong>')
    expect(out).toContain('<strong>more bold</strong>')
    expect(out).not.toContain('<script>')
    expect(out).not.toContain('evil()')
  })

  it('preserves legitimate markdown → HTML conversions', () => {
    expect(renderMarkdown('# Heading')).toContain('<h1>Heading</h1>')
    expect(renderMarkdown('**bold**')).toContain('<strong>bold</strong>')
    expect(renderMarkdown('*italic*')).toContain('<em>italic</em>')
    expect(renderMarkdown('[text](https://example.com)')).toContain(
      '<a href="https://example.com">text</a>',
    )
    expect(renderMarkdown('- item 1\n- item 2')).toContain('<li>item 1</li>')
    expect(renderMarkdown('> quoted')).toContain('<blockquote>')
    expect(renderMarkdown('`code`')).toContain('<code>code</code>')
  })

  it('escapes HTML-like content inside code blocks (not stripped, but entity-escaped)', () => {
    const out = renderMarkdown('```\n<script>inside code</script>\n```')
    expect(out).toContain('&lt;script&gt;')
    expect(out).toContain('inside code')
  })

  it('preserves HTML-like content inside ~~~ fenced code blocks', () => {
    const out = renderMarkdown('~~~html\n<script>alert(1)</script>\n~~~')
    // Content is preserved (entity-escaped by marked's code renderer), not stripped.
    expect(out).toContain('&lt;script&gt;')
    expect(out).toContain('alert(1)')
    expect(out).toContain('&lt;/script&gt;')
  })

  it('strips <style> blocks entirely (including payload)', () => {
    const out = renderMarkdown('<style>body{background:red}</style>')
    expect(out).not.toContain('<style>')
    expect(out).not.toContain('background:red')
  })

  it('neutralizes <svg> with event handlers + embedded <script>', () => {
    const out = renderMarkdown('<svg onload=alert(1)><script>evil()</script></svg>')
    // The embedded <script>...</script> is stripped by the preprocess pass.
    expect(out).not.toContain('evil()')
    // The remaining <svg> tags are dropped by the renderer.html override.
    expect(out).not.toContain('<svg')
    expect(out).not.toContain('onload')
    expect(out).not.toContain('alert(1)')
  })
})

describe('renderMarkdown — URL scheme allowlist (v1 XSS defense, part 2)', () => {
  // Background: marked v18 no longer blocks javascript: hrefs. Markdown
  // [text](url) is a `link` token, not an `html` token, so the
  // renderer.html override and stripDangerousBlocks preprocess do not
  // intercept it. An allowlist in the link/image renderer is the fix.

  it('blocks javascript: in markdown link hrefs', () => {
    const out = renderMarkdown('[click me](javascript:alert(1))')
    expect(out).not.toContain('javascript:')
    expect(out).not.toContain('<a') // no anchor at all
    expect(out).toContain('click me') // visible text preserved
  })

  it('blocks data: in markdown link hrefs', () => {
    const out = renderMarkdown('[payload](data:text/html,<script>alert(1)</script>)')
    expect(out).not.toContain('data:')
    expect(out).not.toContain('<a')
    expect(out).toContain('payload')
  })

  it('blocks vbscript: in markdown link hrefs', () => {
    const out = renderMarkdown('[old](vbscript:msgbox(1))')
    expect(out).not.toContain('vbscript:')
    expect(out).not.toContain('<a')
    expect(out).toContain('old')
  })

  it('blocks file: in markdown link hrefs', () => {
    const out = renderMarkdown('[local](file:///etc/passwd)')
    expect(out).not.toContain('file:')
    expect(out).not.toContain('<a')
    expect(out).toContain('local')
  })

  it('is case-insensitive on scheme matching', () => {
    expect(renderMarkdown('[x](JavaScript:alert(1))')).not.toContain('JavaScript:')
    expect(renderMarkdown('[x](JAVASCRIPT:alert(1))')).not.toContain('JAVASCRIPT:')
    expect(renderMarkdown('[x](DATA:text/html,xss)')).not.toContain('DATA:')
  })

  it('strips data: src in markdown images', () => {
    // Use a clean data URL so marked parses it as an image; the payload
    // example with embedded <svg> would be rejected by marked's URL
    // tokenizer before reaching our renderer override, which is a separate
    // happy accident. This test exercises the image renderer override directly.
    const out = renderMarkdown('![evil](data:image/png;base64,iVBORw0KGgo=)')
    expect(out).not.toContain('<img')
    expect(out).not.toContain('src="data:')
    // Alt text is dropped too — unsafe images render as empty.
  })

  it('strips javascript: src in markdown images', () => {
    const out = renderMarkdown('![xss](javascript:alert(1))')
    expect(out).not.toContain('javascript:')
    expect(out).not.toContain('<img')
  })

  it('preserves http:// links', () => {
    const out = renderMarkdown('[site](http://example.com)')
    expect(out).toContain('href="http://example.com"')
    expect(out).toContain('>site<')
  })

  it('preserves https:// links', () => {
    const out = renderMarkdown('[site](https://example.com/path?q=1)')
    expect(out).toContain('href="https://example.com/path?q=1"')
  })

  it('preserves mailto: links', () => {
    const out = renderMarkdown('[mail me](mailto:hi@example.com)')
    expect(out).toContain('href="mailto:hi@example.com"')
  })

  it('preserves relative URLs (path-based)', () => {
    const out = renderMarkdown('[relative](/foo/bar)')
    expect(out).toContain('href="/foo/bar"')
  })

  it('preserves fragment URLs', () => {
    const out = renderMarkdown('[anchor](#section)')
    expect(out).toContain('href="#section"')
  })

  it('preserves protocol-relative URLs (//example.com)', () => {
    const out = renderMarkdown('[cdn](//example.com/img.png)')
    expect(out).toContain('href="//example.com/img.png"')
  })

  it('preserves https:// images', () => {
    const out = renderMarkdown('![alt](https://example.com/pic.png)')
    expect(out).toContain('<img')
    expect(out).toContain('src="https://example.com/pic.png"')
  })

  it('escapes visible text of blocked links so it cannot smuggle HTML', () => {
    // If someone does [<script>alert(1)</script>](javascript:alert(1)), the
    // visible label must not execute either. Marked already tokenizes the
    // label as inline content, and our fallback escapeHtml call is a
    // belt-and-suspenders defense.
    const out = renderMarkdown('[<b>bold-ish</b>](javascript:alert(1))')
    expect(out).not.toContain('javascript:')
    // The literal <b>...</b> inside the link label is itself an html token
    // and is stripped by renderer.html. Either way, no live <b> leaks out.
    expect(out).not.toContain('<b>bold-ish</b>')
  })
})

describe('renderMarkdown — YouTube embeds (the one allowlisted embed)', () => {
  const ID = '3mlRiF-LeMc'
  const SRC = `https://www.youtube-nocookie.com/embed/${ID}`

  it.each([
    `https://youtu.be/${ID}`,
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://youtu.be/${ID}?si=AbCdEf123`,
    `https://www.youtube.com/watch?v=${ID}&list=PL123&index=2`,
  ])('turns a paragraph holding only %s into a player', (url) => {
    const out = renderMarkdown(`Intro.\n\n${url}\n\nOutro.`)
    expect(out).toContain(`<iframe src="${SRC}"`)
    expect(out).not.toContain('<a href')
    expect(out).toContain('<p>Intro.</p>')
    expect(out).toContain('<p>Outro.</p>')
  })

  it('emits a lazy, titled, permission-limited player', () => {
    const out = renderMarkdown(`https://youtu.be/${ID}`)
    expect(out).toContain('loading="lazy"')
    expect(out).toContain('title="YouTube video"')
    expect(out).toContain('allow="autoplay; encrypted-media; picture-in-picture"')
    expect(out).toContain('allowfullscreen')
    expect(out).toContain('referrerpolicy="strict-origin-when-cross-origin"')
    expect(out).not.toContain('<p>')
  })

  it.each([
    ['90', 90],
    ['90s', 90],
    ['1m30s', 90],
    ['1h2m3s', 3723],
  ])('maps t=%s to start=%i', (t, start) => {
    expect(renderMarkdown(`https://youtu.be/${ID}?t=${t}`)).toContain(`src="${SRC}?start=${start}"`)
  })

  it('ignores an unparseable or zero t=', () => {
    expect(renderMarkdown(`https://youtu.be/${ID}?t=soon`)).toContain(`src="${SRC}"`)
    expect(renderMarkdown(`https://youtu.be/${ID}?t=0`)).toContain(`src="${SRC}"`)
  })

  it.each([
    ['a 10-char id', 'https://youtu.be/3mlRiF-LeM'],
    ['a 12-char id', 'https://youtu.be/3mlRiF-LeMcc'],
    ['a bad char in the id', 'https://youtu.be/3mlRiF-LeM!'],
    ['an html-ish id', 'https://www.youtube.com/watch?v=%22%3E%3Cb%3Ex'],
    ['plain http', `http://youtu.be/${ID}`],
    ['a look-alike host', `https://youtube.com.evil.example/watch?v=${ID}`],
    ['an unknown youtube path', `https://www.youtube.com/embed/${ID}`],
    ['extra text on the line', `Watch this: https://youtu.be/${ID}`],
    ['a second line in the paragraph', `https://youtu.be/${ID}\nmore words`],
    ['an explicit markdown link', `[the video](https://youtu.be/${ID})`],
  ])('keeps %s as a normal link, no player', (_label, md) => {
    const out = renderMarkdown(md)
    expect(out).not.toContain('<iframe')
    expect(out).not.toContain('youtube-nocookie')
  })

  it('does not embed a URL inside a code block', () => {
    const out = renderMarkdown('```\nhttps://youtu.be/' + ID + '\n```')
    expect(out).not.toContain('<iframe')
    expect(out).toContain('<code>')
  })

  it('still strips a raw <iframe> pointing at YouTube', () => {
    const out = renderMarkdown(`<iframe src="${SRC}"></iframe>`)
    expect(out).not.toContain('<iframe')
    expect(out).not.toContain('youtube')
  })

  it('renders a plain link instead of a player when embeds are off (feeds)', () => {
    const out = renderMarkdown(`https://youtu.be/${ID}`, { embeds: false })
    expect(out).not.toContain('<iframe')
    expect(out).toContain(`<a href="https://youtu.be/${ID}">https://youtu.be/${ID}</a>`)
  })
})

describe('renderMarkdown — tables scroll inside the column', () => {
  const TABLE = '| | A | B |\n|---|---|---|\n| Free | Yes | No |\n'
  const OPEN = '<div class="table-scroll" role="region" aria-label="Table" tabindex="0"><table>'

  it('wraps every table in a focusable, labelled scroll region', () => {
    const out = renderMarkdown(`${TABLE}\ntext\n\n${TABLE}`)
    expect(out.split(OPEN)).toHaveLength(3)
    expect(out.split('</table></div>')).toHaveLength(3)
  })

  it('leaves feed tables bare (readers style them)', () => {
    const out = renderMarkdown(TABLE, { embeds: false })
    expect(out).toContain('<table>')
    expect(out).not.toContain('table-scroll')
  })

  it('keeps a "<table>" written in code as text', () => {
    const out = renderMarkdown('`<table>` and\n\n```\n<table></table>\n```')
    expect(out).not.toContain('table-scroll')
    expect(out).toContain('&lt;table&gt;')
  })

  it('ships theme CSS that scrolls the box and pins the first column', () => {
    const css = readFileSync(
      join(import.meta.dirname, '..', 'src', 'themes', 'minimal', 'style.css'),
      'utf8',
    )
    expect(css).toMatch(/article \.table-scroll \{[^}]*overflow-x: auto/)
    expect(css).toMatch(/article :is\(th, td\):first-child \{[^}]*position: sticky/)
  })
})

describe('createRenderer — renderPost', () => {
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

  it('writes post HTML + CSS + favicon to disk at the expected path', () => {
    const { blog } = createBlog(store, { name: 'test-blog' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://test.example.com' })

    const post = makePost({ blogId: blog.id, slug: 'hello', title: 'Hello!' })
    renderer.renderPost(blog.id, post)

    const postPath = join(outputDir, blog.id, 'hello', 'index.html')
    const cssPath = join(outputDir, blog.id, 'style.css')
    const faviconPath = join(outputDir, blog.id, 'favicon.svg')
    expect(existsSync(postPath)).toBe(true)
    expect(existsSync(cssPath)).toBe(true)
    expect(existsSync(faviconPath)).toBe(true)

    const html = readFileSync(postPath, 'utf8')
    expect(html).toContain('<title>Hello! — test-blog</title>')
    expect(html).toContain('<h1>Hello!</h1>')
  })

  it('uses relative hrefs (../style.css and ..) so path-based and subdomain blogs both work', () => {
    const { blog } = createBlog(store, {})
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://example.com/b/xxx' })
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 's' }))

    const html = readFileSync(join(outputDir, blog.id, 's', 'index.html'), 'utf8')
    expect(html).toContain('href="../style.css"')
    expect(html).toContain('href="../favicon.svg"')
    expect(html).toContain('href=".."')
    expect(html).toContain('<header class="masthead">')
    expect(html).toContain('class="masthead-name"')
  })

  it('shows blog.id as blogName for unnamed blogs', () => {
    const { blog } = createBlog(store, {})
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://ex.com' })
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 's' }))

    const html = readFileSync(join(outputDir, blog.id, 's', 'index.html'), 'utf8')
    expect(html).toContain(blog.id)
  })

  it('renders canonical URL as baseUrl + /slug/ (trailing slash matches directory layout)', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 'my-slug' }))

    const html = readFileSync(join(outputDir, blog.id, 'my-slug', 'index.html'), 'utf8')
    expect(html).toContain('href="https://b.example.com/my-slug/"')
  })

  it('normalizes baseUrl: trailing slash present whether or not the caller supplied one', () => {
    // The renderer's baseUrl is also the user-facing blog URL (returned
    // as blog_url and shown in onboarding). Without a trailing slash the
    // browser at /b/<id> resolves the relative style.css href against
    // /b/, so CSS 404s. Normalizing here means callers can pass either
    // form and both renderer.baseUrl and canonical URLs end up correct.
    const { blog } = createBlog(store, {})
    const r1 = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    const r2 = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com/' })

    expect(r1.baseUrl).toBe('https://b.example.com/')
    expect(r2.baseUrl).toBe('https://b.example.com/')

    r1.renderPost(blog.id, makePost({ blogId: blog.id, slug: 's1' }))
    const html = readFileSync(join(outputDir, blog.id, 's1', 'index.html'), 'utf8')
    // No double slash even though the unnormalized form would have produced one.
    expect(html).not.toContain('//s1/')
    expect(html).toContain('href="https://b.example.com/s1/"')
  })

  it('ensureThemeAssets always overwrites (picks up theme changes on re-render)', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 's' }))

    const cssPath = join(outputDir, blog.id, 'style.css')
    const faviconPath = join(outputDir, blog.id, 'favicon.svg')
    const freshCss = readFileSync(cssPath, 'utf8')
    const freshFavicon = readFileSync(faviconPath, 'utf8')

    writeFileSync(cssPath, '/* STALE */', 'utf8')
    writeFileSync(faviconPath, '<!-- STALE -->', 'utf8')
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 't' }))
    expect(readFileSync(cssPath, 'utf8')).toBe(freshCss)
    expect(readFileSync(faviconPath, 'utf8')).toBe(freshFavicon)
  })

  it('renders the post body as HTML (markdown passes through renderMarkdown)', () => {
    const { blog } = createBlog(store, {})
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://ex.com' })
    renderer.renderPost(
      blog.id,
      makePost({
        blogId: blog.id,
        slug: 's',
        body: '# Heading\n\nParagraph.',
      }),
    )

    const html = readFileSync(join(outputDir, blog.id, 's', 'index.html'), 'utf8')
    expect(html).toContain('<h1>Heading</h1>')
    expect(html).toContain('<p>Paragraph.</p>')
  })

  // SEO surface — integration tests covering the buildSeoMeta + buildJsonLd
  // pipeline end-to-end through the rendered HTML on disk.
  it('emits canonical link, OG meta, Twitter Card, and JSON-LD for a published post', () => {
    const { blog } = createBlog(store, { name: 'test-blog' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(
      blog.id,
      makePost({ blogId: blog.id, slug: 'my-post', title: 'My Post', body: 'Hello world.' }),
    )

    const html = readFileSync(join(outputDir, blog.id, 'my-post', 'index.html'), 'utf8')
    expect(html).toContain('<link rel="canonical"')
    expect(html).toContain('<meta property="og:title" content="My Post">')
    expect(html).toContain('<meta property="og:type" content="article">')
    expect(html).toContain('<meta name="twitter:card"')
    expect(html).toContain('<script type="application/ld+json">')
    expect(html).toContain('"@type":"BlogPosting"')
  })

  it('uses seoTitle and seoDescription when present', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(
      blog.id,
      makePost({
        blogId: blog.id,
        slug: 's',
        title: 'Default',
        body: 'Body.',
        seoTitle: 'Override',
        seoDescription: 'Custom.',
      }),
    )

    const html = readFileSync(join(outputDir, blog.id, 's', 'index.html'), 'utf8')
    // seoTitle is the whole search title, as written: no blog name appended.
    expect(html).toContain('<title>Override</title>')
    expect(html).toContain('<h1>Default</h1>')
    expect(html).toContain('<meta property="og:title" content="Override">')
    expect(html).toContain('<meta name="description" content="Custom.">')
  })

  it('falls back to the title in <title> when seoTitle is blank', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(
      blog.id,
      makePost({ blogId: blog.id, slug: 's', title: 'Default', seoTitle: '   ' }),
    )

    const html = readFileSync(join(outputDir, blog.id, 's', 'index.html'), 'utf8')
    expect(html).toContain('<title>Default — bb</title>')
  })

  it('produces single-slash canonical URL regardless of baseUrl trailing slash', () => {
    // Platform passes named-blog base URLs with a trailing slash; the renderer
    // must normalize so canonical/og:url/JSON-LD mainEntityOfPage are
    // identical for slashed and non-slashed input.
    const { blog: blogA } = createBlog(store, { name: 'aa' })
    const rendererA = createRenderer({ store, outputDir, baseUrl: 'https://a.example.com' })
    rendererA.renderPost(blogA.id, makePost({ blogId: blogA.id, slug: 'p' }))
    const htmlA = readFileSync(join(outputDir, blogA.id, 'p', 'index.html'), 'utf8')

    // Fresh outputDir for the trailing-slash variant — same blog id collision otherwise.
    const outputDirB = join(dir, 'out2')
    const { blog: blogB } = createBlog(store, { name: 'bb' })
    const rendererB = createRenderer({
      store,
      outputDir: outputDirB,
      baseUrl: 'https://a.example.com/',
    })
    rendererB.renderPost(blogB.id, makePost({ blogId: blogB.id, slug: 'p' }))
    const htmlB = readFileSync(join(outputDirB, blogB.id, 'p', 'index.html'), 'utf8')

    // Both must contain the single-slash canonical, never `//p/`.
    expect(htmlA).toContain('href="https://a.example.com/p/"')
    expect(htmlB).toContain('href="https://a.example.com/p/"')
    expect(htmlA).not.toContain('//p/')
    expect(htmlB).not.toContain('//p/')
  })

  // Phase 3 — postprocessHtml hook on RendererConfig. Platform uses
  // this to inject analytics <script> tags; self-hosted callers pass
  // nothing and get identity behavior.
  it('postprocessHtml: invokes with the rendered HTML and blog id, writes the return value', () => {
    const { blog } = createBlog(store, { name: 'pp' })
    const calls: Array<{ html: string; blogId: string }> = []
    const renderer = createRenderer({
      store,
      outputDir,
      baseUrl: 'https://b.example.com',
      postprocessHtml: (html, blogId) => {
        calls.push({ html, blogId })
        return html.replace('</head>', '<script>injected</script>\n</head>')
      },
    })
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 'pp', title: 'PP' }))

    expect(calls.length).toBeGreaterThanOrEqual(1)
    expect(calls[0].blogId).toBe(blog.id)
    expect(calls[0].html).toContain('<title>PP — pp</title>')

    const html = readFileSync(join(outputDir, blog.id, 'pp', 'index.html'), 'utf8')
    expect(html).toContain('<script>injected</script>')
    expect(html).toContain('</head>')
  })

  it('postprocessHtml: identity (no transform) when absent', () => {
    const { blog } = createBlog(store, { name: 'noid' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 'noid' }))

    const html = readFileSync(join(outputDir, blog.id, 'noid', 'index.html'), 'utf8')
    expect(html).not.toContain('<script>injected</script>')
    expect(html).toContain('<link rel="canonical"')
  })

  it('postprocessHtml: invoked from renderBlog as well as renderPost', () => {
    const { blog } = createBlog(store, { name: 'ppb' })
    let count = 0
    const renderer = createRenderer({
      store,
      outputDir,
      baseUrl: 'https://b.example.com',
      postprocessHtml: (html) => {
        count++
        return html
      },
    })
    // Use a draft so we get exactly one renderPost call (no manifest pass)
    renderer.renderPost(
      blog.id,
      makePost({ blogId: blog.id, slug: 'one', status: 'draft', publishedAt: null }),
    )
    const afterPost = count
    renderer.renderBlog(blog.id)

    // renderPost on a draft → 1 HTML write; renderBlog → 1 HTML write.
    expect(afterPost).toBe(1)
    expect(count - afterPost).toBe(1)
  })

  it('postprocessHtml: NOT invoked for .md / feed.xml / sitemap.xml / llms.txt', () => {
    const { blog } = createBlog(store, { name: 'ppm' })
    const seen: string[] = []
    const renderer = createRenderer({
      store,
      outputDir,
      baseUrl: 'https://b.example.com',
      postprocessHtml: (html) => {
        seen.push(html.slice(0, 30))
        return html
      },
    })
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 'mdtest' }))

    // Every captured snippet must be HTML, not markdown / XML.
    expect(seen.length).toBeGreaterThanOrEqual(1)
    for (const head of seen) {
      expect(head.toLowerCase()).toMatch(/^<!doctype html/)
    }

    // And the .md / manifest files themselves never contain the marker
    // a hook could plausibly leave behind.
    const md = readFileSync(join(outputDir, blog.id, 'mdtest.md'), 'utf8')
    expect(md.startsWith('---')).toBe(true) // frontmatter, not HTML
    const feed = readFileSync(join(outputDir, blog.id, 'feed.xml'), 'utf8')
    expect(feed.startsWith('<?xml')).toBe(true)
    const sitemap = readFileSync(join(outputDir, blog.id, 'sitemap.xml'), 'utf8')
    expect(sitemap.startsWith('<?xml')).toBe(true)
    const llms = readFileSync(join(outputDir, blog.id, 'llms.txt'), 'utf8')
    expect(llms.startsWith('#')).toBe(true)
    const robots = readFileSync(join(outputDir, blog.id, 'robots.txt'), 'utf8')
    expect(robots.startsWith('# ')).toBe(true)
  })

  // Phase 2 — agent-readable file outputs (.md, llms.txt, feed.xml, sitemap.xml)
  it('writes <slug>.md, llms.txt, feed.xml, sitemap.xml on publish', () => {
    const { blog } = createBlog(store, { name: 'phase2-pub' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 'hello' }))

    expect(existsSync(join(outputDir, blog.id, 'hello.md'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'llms.txt'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'feed.xml'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'sitemap.xml'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'robots.txt'))).toBe(true)
  })

  it("points robots.txt at the blog's own sitemap, from the resolved baseUrl", () => {
    const { blog } = createBlog(store, { name: 'robots' })
    // No trailing slash: the Sitemap line must still be a clean absolute URL.
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://blog.example.com' })
    createPost(store, renderer, blog.id, { title: 'A', slug: 'aa', body: 'body' })

    const robots = readFileSync(join(outputDir, blog.id, 'robots.txt'), 'utf8')
    expect(robots).toContain('User-agent: *\nAllow: /\n')
    expect(robots).toContain('\nSitemap: https://blog.example.com/sitemap.xml\n')
  })

  it("never overwrites an operator's own robots.txt", () => {
    const { blog } = createBlog(store, { name: 'own-robots' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://blog.example.com' })
    const own = 'User-agent: *\nDisallow: /private/\n'
    mkdirSync(join(outputDir, blog.id), { recursive: true })
    writeFileSync(join(outputDir, blog.id, 'robots.txt'), own)

    createPost(store, renderer, blog.id, { title: 'A', slug: 'aa', body: 'body' })

    expect(readFileSync(join(outputDir, blog.id, 'robots.txt'), 'utf8')).toBe(own)
  })

  it("an unreadable robots.txt is the operator's: publish and unpublish still succeed", async () => {
    const { blog } = createBlog(store, { name: 'locked-robots' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://blog.example.com' })
    const path = join(outputDir, blog.id, 'robots.txt')
    const own = 'User-agent: *\nDisallow: /\n'
    mkdirSync(join(outputDir, blog.id), { recursive: true })
    writeFileSync(path, own)
    chmodSync(path, 0o000) // e.g. root:www-data 0640, served by the web server, unreadable to us
    try {
      createPost(store, renderer, blog.id, { title: 'A', slug: 'aa', body: 'body' })
      const { updatePost } = await import('../src/posts.js')
      updatePost(store, renderer, blog.id, 'aa', { status: 'draft' })
      expect(existsSync(join(outputDir, blog.id, 'aa', 'index.html'))).toBe(false)
    } finally {
      chmodSync(path, 0o644)
    }
    expect(readFileSync(path, 'utf8')).toBe(own)
  })

  it('keeps its own robots.txt current when the base URL moves', () => {
    const { blog } = createBlog(store, { name: 'moved' })
    const before = createRenderer({ store, outputDir, baseUrl: 'https://moved.example.com' })
    createPost(store, before, blog.id, { title: 'A', slug: 'aa', body: 'body' })

    // e.g. a custom domain is added and the consumer re-renders
    const after = createRenderer({ store, outputDir, baseUrl: 'https://blog.moved.test' })
    after.renderManifests(blog.id)

    const robots = readFileSync(join(outputDir, blog.id, 'robots.txt'), 'utf8')
    expect(robots).toContain('\nSitemap: https://blog.moved.test/sitemap.xml\n')
    expect(robots).not.toContain('moved.example.com')
  })

  it('emits frontmatter + raw body in <slug>.md, not the rendered HTML', () => {
    const { blog } = createBlog(store, { name: 'phase2-md' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(
      blog.id,
      makePost({
        blogId: blog.id,
        slug: 'raw',
        title: 'Raw Source',
        body: '# Heading\n\nParagraph.',
      }),
    )

    const md = readFileSync(join(outputDir, blog.id, 'raw.md'), 'utf8')
    expect(md).toContain('---\ntitle: "Raw Source"')
    expect(md).toContain('slug: "raw"')
    expect(md).toContain('canonical: "https://b.example.com/raw/"')
    expect(md).toContain('# Heading\n\nParagraph.')
    // Frontmatter ends with closing --- before the body
    const fenceEnd = md.indexOf('---', 4) // skip the opening ---
    const body = md.slice(fenceEnd + 3).trim()
    expect(body).toBe('# Heading\n\nParagraph.')
  })

  it('lists the post in llms.txt with canonical URL and resolved description', () => {
    const { blog } = createBlog(store, { name: 'phase2-llms' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    createPost(store, renderer, blog.id, {
      title: 'First Post',
      slug: 'first',
      body: 'A short body.',
      seoDescription: 'Hand-curated SEO desc.',
    })

    const llms = readFileSync(join(outputDir, blog.id, 'llms.txt'), 'utf8')
    expect(llms).toContain('# phase2-llms')
    expect(llms).toContain('## Posts')
    expect(llms).toContain('- [First Post](https://b.example.com/first/): Hand-curated SEO desc.')
  })

  it('emits a valid RSS feed with one item per published post', () => {
    const { blog } = createBlog(store, { name: 'phase2-rss' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    createPost(store, renderer, blog.id, {
      title: 'X Post',
      slug: 'xp',
      body: 'Body.',
    })

    const feed = readFileSync(join(outputDir, blog.id, 'feed.xml'), 'utf8')
    expect(feed).toContain('<?xml version="1.0" encoding="UTF-8"?>')
    expect(feed).toContain('<rss version="2.0"')
    expect(feed).toContain('<title>phase2-rss</title>')
    expect(feed).toContain('<title>X Post</title>')
    expect(feed).toContain('<link>https://b.example.com/xp/</link>')
    expect(feed).toContain('<content:encoded><![CDATA[')
  })

  it('embeds a bare YouTube URL on the page; feed.xml and <slug>.md keep a plain link', () => {
    const { blog } = createBlog(store, { name: 'yt' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    const url = 'https://youtu.be/3mlRiF-LeMc'
    createPost(store, renderer, blog.id, { title: 'Video', slug: 'vid', body: `Hi.\n\n${url}\n` })

    const html = readFileSync(join(outputDir, blog.id, 'vid', 'index.html'), 'utf8')
    expect(html).toContain('<iframe src="https://www.youtube-nocookie.com/embed/3mlRiF-LeMc"')

    const feed = readFileSync(join(outputDir, blog.id, 'feed.xml'), 'utf8')
    expect(feed).not.toContain('<iframe')
    expect(feed).toContain(`<a href="${url}">${url}</a>`)

    const md = readFileSync(join(outputDir, blog.id, 'vid.md'), 'utf8')
    expect(md).toContain(`\n${url}\n`)
    expect(md).not.toContain('iframe')
  })

  it('emits a sitemap with the blog root plus every published post URL', () => {
    const { blog } = createBlog(store, { name: 'phase2-sm' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    createPost(store, renderer, blog.id, { title: 'A', slug: 'aa', body: 'body' })
    createPost(store, renderer, blog.id, { title: 'B', slug: 'bb', body: 'body' })

    const sm = readFileSync(join(outputDir, blog.id, 'sitemap.xml'), 'utf8')
    expect(sm).toContain('<loc>https://b.example.com/</loc>')
    expect(sm).toContain('<loc>https://b.example.com/aa/</loc>')
    expect(sm).toContain('<loc>https://b.example.com/bb/</loc>')
    expect((sm.match(/<url>/g) ?? []).length).toBe(3) // root + 2 posts
  })

  it('skips .md emission for drafts (no canonical URL)', () => {
    const { blog } = createBlog(store, { name: 'phase2-draft' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(
      blog.id,
      makePost({ blogId: blog.id, slug: 'dd', status: 'draft', publishedAt: null }),
    )
    expect(existsSync(join(outputDir, blog.id, 'dd.md'))).toBe(false)
  })

  it('advertises the .md source and the RSS feed in a published post page head', () => {
    const { blog } = createBlog(store, { name: 'heads' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://example.com/b/heads' })
    createPost(store, renderer, blog.id, { title: 'A', slug: 'aa', body: 'body' })

    const html = readFileSync(join(outputDir, blog.id, 'aa', 'index.html'), 'utf8')
    expect(html).toContain(
      '<link rel="alternate" type="text/markdown" href="https://example.com/b/heads/aa.md">',
    )
    expect(html).toContain(
      '<link rel="alternate" type="application/rss+xml" title="heads" href="https://example.com/b/heads/feed.xml" />',
    )
    expect(existsSync(join(outputDir, blog.id, 'aa.md'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'feed.xml'))).toBe(true)
  })

  it('gives a draft post page no .md link (it has no .md file)', () => {
    const { blog } = createBlog(store, { name: 'heads-draft' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(
      blog.id,
      makePost({ blogId: blog.id, slug: 'dd', status: 'draft', publishedAt: null }),
    )

    const html = readFileSync(join(outputDir, blog.id, 'dd', 'index.html'), 'utf8')
    expect(html).not.toContain('text/markdown')
  })

  it('advertises the RSS feed on the home page', () => {
    const { blog } = createBlog(store, { name: 'heads-home' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    createPost(store, renderer, blog.id, { title: 'A', slug: 'aa', body: 'body' })

    const html = readFileSync(join(outputDir, blog.id, 'index.html'), 'utf8')
    expect(html).toContain(
      '<link rel="alternate" type="application/rss+xml" title="heads-home" href="https://b.example.com/feed.xml" />',
    )
    expect(html).not.toContain('text/markdown')
  })
})

describe('createRenderer — smaller copies of uploaded images', () => {
  const limits = { maxBytes: 5_000_000, maxTotalBytesPerBlog: null }
  const baseUrl = 'https://b.example/'
  let dir: string
  let store: Store
  let outputDir: string
  let renderer: ReturnType<typeof createRenderer>
  let photo: Uint8Array

  beforeAll(async () => {
    photo = new Uint8Array(await noisePhoto(1000, 500))
  })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    outputDir = join(dir, 'out')
    renderer = createRenderer({ store, outputDir, baseUrl })
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const upload = (blog: Blog) =>
    uploadMediaWithVariants(store, renderer, limits, blog, {
      filename: 'photo.jpg',
      contentType: 'image/jpeg',
      bytes: photo,
    })
  const read = (blog: Blog, ...path: string[]) =>
    readFileSync(join(outputDir, blog.id, ...path), 'utf8')
  // Each <picture>: the files it offers, and its <img>.
  const pictures = (html: string) =>
    [...html.matchAll(/<picture><source [^>]*srcset="([^"]*)"[^>]*>(<img .*?>)<\/picture>/g)].map(
      ([, srcset, img]) => ({
        copies: srcset.split(', ').map((c) => c.split(' ')[0].slice(baseUrl.length)),
        img,
      }),
    )

  it('offers them on the cover, in the body and in the list; the original stays the source', async () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const media = await upload(blog)
    createPost(store, renderer, blog.id, {
      title: 'Trip',
      slug: 'trip',
      body: `Hi\n\n![A "big" > b & c](${media.url} "Say > \\"hi\\"")\n\n![x](https://cdn.example/x.jpg)`,
      coverImage: media.url,
    })

    const page = read(blog, 'trip', 'index.html')
    const [cover, body, ...rest] = pictures(page)
    expect(rest).toEqual([])
    const [thumb] = pictures(read(blog, 'index.html'))
    for (const { copies, img } of [cover, body, thumb]) {
      expect(img).toContain(`src="${media.url}"`)
      expect(copies.length).toBeGreaterThan(1)
      for (const file of copies) expect(existsSync(join(outputDir, blog.id, file))).toBe(true)
    }
    for (const { img } of [cover, body]) expect(img).toContain('width="1000" height="500"')
    expect(cover.img).toContain('fetchpriority="high"')
    expect(cover.img).not.toContain('loading="lazy"')
    expect(body.img).toContain('loading="lazy"')
    expect(body.img).toContain('alt="A &quot;big&quot; &gt; b &amp; c"')
    expect(body.img).toContain('title="Say &gt; &quot;hi&quot;"')
    expect(page).toContain('<img src="https://cdn.example/x.jpg" alt="x">')

    // Link previews and feeds keep the original.
    expect(page).toMatch(new RegExp(`property="og:image" content="${media.url}"`))
    const feed = read(blog, 'feed.xml')
    expect(feed).toContain(media.url)
    expect(feed).not.toContain('.webp')
  })

  it('a first body image with no cover above it loads at once, in a draft too', async () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const { url } = await upload(blog)
    renderer.renderPost(
      blog.id,
      makePost({ blogId: blog.id, status: 'draft', body: `![a](${url})\n\n![b](${url})` }),
    )
    const lazy = pictures(read(blog, 'hello', 'index.html')).map(({ img }) =>
      img.includes('loading="lazy"'),
    )
    expect(lazy).toEqual([false, true])
  })

  it('leaves every other image alone, another blog’s uploads included', async () => {
    const mine = createBlog(store, { name: 'mine' }).blog
    const theirs = createBlog(store, { name: 'theirs' }).blog
    const own = await upload(mine)
    const foreign = await upload(theirs)
    // As uploaded before copies existed.
    const old = uploadMedia(store, renderer, limits, mine, {
      filename: 'old.jpg',
      contentType: 'image/jpeg',
      bytes: photo,
    })
    const urls = [
      foreign.url,
      old.url,
      own.url.replace('b.example', 'elsewhere.example'),
      `${own.url}?v=1`,
    ]
    const body = urls.map((u) => `![i](${u})`).join('\n\n') + `\n\n\`<img src="${own.url}">\``
    for (const coverImage of urls) {
      renderer.renderPost(mine.id, makePost({ blogId: mine.id, body, coverImage }))
      const html = read(mine, 'hello', 'index.html')
      expect(html).not.toContain('<picture')
      for (const u of urls) expect(html).toContain(`<img src="${u}" alt="i">`)
    }
  })
})

describe('createRenderer — Phase 2 lifecycle teardown', () => {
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

  it('removes <slug>.md and regenerates manifests when post is deleted', async () => {
    const { blog } = createBlog(store, { name: 'tdown' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    createPost(store, renderer, blog.id, { title: 'A', slug: 'aa', body: 'body' })
    createPost(store, renderer, blog.id, { title: 'B', slug: 'bb', body: 'body' })

    expect(existsSync(join(outputDir, blog.id, 'aa.md'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'bb.md'))).toBe(true)

    const { deletePost } = await import('../src/posts.js')
    deletePost(store, renderer, blog.id, 'aa')

    expect(existsSync(join(outputDir, blog.id, 'aa.md'))).toBe(false)
    expect(existsSync(join(outputDir, blog.id, 'aa', 'index.html'))).toBe(false)
    // Manifests regenerated minus the deleted post
    const sm = readFileSync(join(outputDir, blog.id, 'sitemap.xml'), 'utf8')
    expect(sm).not.toContain('<loc>https://b.example.com/aa/</loc>')
    expect(sm).toContain('<loc>https://b.example.com/bb/</loc>')
    const feed = readFileSync(join(outputDir, blog.id, 'feed.xml'), 'utf8')
    expect(feed).not.toContain('<link>https://b.example.com/aa/</link>')
  })

  it('removes <slug>.md when a published post transitions to draft', async () => {
    const { blog } = createBlog(store, { name: 'unpub' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    createPost(store, renderer, blog.id, { title: 'A', slug: 'aa', body: 'body' })

    expect(existsSync(join(outputDir, blog.id, 'aa.md'))).toBe(true)

    const { updatePost } = await import('../src/posts.js')
    updatePost(store, renderer, blog.id, 'aa', { status: 'draft' })

    expect(existsSync(join(outputDir, blog.id, 'aa.md'))).toBe(false)
    expect(existsSync(join(outputDir, blog.id, 'aa', 'index.html'))).toBe(false)
    // sitemap no longer lists the now-draft post
    const sm = readFileSync(join(outputDir, blog.id, 'sitemap.xml'), 'utf8')
    expect(sm).not.toContain('<loc>https://b.example.com/aa/</loc>')
  })
})

describe('createRenderer — renderBlog', () => {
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

  it('writes the blog index HTML + CSS + favicon to disk', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderBlog(blog.id)

    expect(existsSync(join(outputDir, blog.id, 'index.html'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'style.css'))).toBe(true)
    expect(existsSync(join(outputDir, blog.id, 'favicon.svg'))).toBe(true)

    const html = readFileSync(join(outputDir, blog.id, 'index.html'), 'utf8')
    expect(html).toContain('href="favicon.svg"')
  })

  it('writes an empty feed on a blog with no published posts, so the RSS link resolves', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderBlog(blog.id)

    const html = readFileSync(join(outputDir, blog.id, 'index.html'), 'utf8')
    expect(html).toContain('type="application/rss+xml"')
    expect(html).toContain('href="https://b.example.com/feed.xml"')
    const feed = readFileSync(join(outputDir, blog.id, 'feed.xml'), 'utf8')
    expect(feed).toContain('<rss')
    expect(feed).not.toContain('<item>')
  })

  it("rewrites a no-post blog's feed with the current baseUrl", () => {
    const { blog } = createBlog(store, { name: 'bb' })
    createRenderer({ store, outputDir, baseUrl: 'https://old.example.com' }).renderBlog(blog.id)
    createRenderer({ store, outputDir, baseUrl: 'https://new.example.com' }).renderBlog(blog.id)

    const feed = readFileSync(join(outputDir, blog.id, 'feed.xml'), 'utf8')
    expect(feed).toContain('https://new.example.com/')
    expect(feed).not.toContain('old.example.com')
  })

  it('leaves an existing feed alone on a blog with published posts', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    store.db
      .prepare(
        `INSERT INTO posts (id, blog_id, slug, title, body, status, published_at)
         VALUES ('p1', ?, 'pub', 'Pub', 'x', 'published', '2025-01-01T00:00:00Z')`,
      )
      .run(blog.id)
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    mkdirSync(join(outputDir, blog.id), { recursive: true })
    writeFileSync(join(outputDir, blog.id, 'feed.xml'), 'existing')
    renderer.renderBlog(blog.id)

    expect(readFileSync(join(outputDir, blog.id, 'feed.xml'), 'utf8')).toBe('existing')
  })

  it('lists published posts newest-first in the index', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const insert = store.db.prepare(
      `INSERT INTO posts (id, blog_id, slug, title, body, status, published_at)
       VALUES (?, ?, ?, ?, ?, 'published', ?)`,
    )
    insert.run('p1', blog.id, 'first', 'First', 'x', '2025-01-01T00:00:00Z')
    insert.run('p2', blog.id, 'second', 'Second', 'x', '2025-02-01T00:00:00Z')

    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderBlog(blog.id)

    const html = readFileSync(join(outputDir, blog.id, 'index.html'), 'utf8')
    const secondIdx = html.indexOf('>Second<')
    const firstIdx = html.indexOf('>First<')
    expect(secondIdx).toBeGreaterThan(-1)
    expect(firstIdx).toBeGreaterThan(-1)
    expect(secondIdx).toBeLessThan(firstIdx)
  })

  it('excludes drafts from the index', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const insert = store.db.prepare(
      `INSERT INTO posts (id, blog_id, slug, title, body, status, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    insert.run('p1', blog.id, 'pub', 'Pub', 'x', 'published', '2025-01-01T00:00:00Z')
    insert.run('p2', blog.id, 'draft', 'Draft', 'x', 'draft', null)

    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderBlog(blog.id)

    const html = readFileSync(join(outputDir, blog.id, 'index.html'), 'utf8')
    expect(html).toContain('>Pub<')
    expect(html).not.toContain('>Draft<')
  })

  it('uses relative "style.css" href (not "../style.css") in the index', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderBlog(blog.id)

    const html = readFileSync(join(outputDir, blog.id, 'index.html'), 'utf8')
    expect(html).toContain('href="style.css"')
    expect(html).not.toContain('href="../style.css"')
  })
})

describe('renderPostList — null publishedAt branch', () => {
  it('renders an empty datetime attribute when publishedAt is null', () => {
    const out = renderPostList([makePost({ publishedAt: null })], 'en-US', 'https://b.example/')
    expect(out).toContain('datetime=""')
  })
})

describe('renderPost — null publishedAt branch', () => {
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

  it('renders an empty datetime attribute when a post has no publishedAt (still writes file)', () => {
    const { blog } = createBlog(store, {})
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://ex.com' })
    renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 's', publishedAt: null }))

    const html = readFileSync(join(outputDir, blog.id, 's', 'index.html'), 'utf8')
    expect(html).toContain('datetime=""')
  })
})

describe('MutationRenderer.mediaDir', () => {
  it('returns <outputDir>/<blogId>/_media without creating the directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slopit-mediadir-'))
    const store = createStore({ dbPath: join(dir, 'test.db') })
    const outputDir = join(dir, 'out')
    const renderer = createRenderer({ store, outputDir, baseUrl: 'http://x/' })

    const got = renderer.mediaDir('blog_abc123')
    expect(got).toBe(join(outputDir, 'blog_abc123', '_media'))
    expect(existsSync(got)).toBe(false)

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
})
