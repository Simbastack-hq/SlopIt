import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  readFileSync,
  existsSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import Database from 'better-sqlite3'
import { Marked } from 'marked'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { escapeHtml, render } from '../src/rendering/templates.js'
import {
  formatDate,
  renderPostList,
  renderTagList,
  renderPoweredBy,
  renderCoverImage,
  renderParentSiteLink,
  createRenderer,
  type MutationRenderer,
  type RendererConfig,
} from '../src/rendering/generator.js'
import { renderFallback, type TrustedAttachment } from '../src/rendering/fallback.js'
import { renderMarkdown } from '../src/rendering/markdown.js'
import { createStore, type Store } from '../src/db/store.js'
import { createBlog } from '../src/blogs.js'
import { setFact } from '../src/facts.js'
import { currentArticleRevision, renderedArticleRevision } from '../src/interactive/drafts.js'
import { uploadMedia, uploadMediaWithVariants } from '../src/media.js'
import { mapErrorToEnvelope } from '../src/envelope.js'
import { createPost, deletePost, getPost, listPosts, updatePost } from '../src/posts.js'
import { publishDuePosts } from '../src/schedule.js'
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

  it('escapes ampersands first (order matters)', () => {
    expect(escapeHtml('<&')).toBe('&lt;&amp;')
  })
})

describe('render', () => {
  it('escapes {{var}} and inserts {{{var}}} raw', () => {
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
  // Locale output and UTC pinning: tests/language.test.ts.
  it('returns empty string for a missing date', () => {
    expect(formatDate(null, 'en-US')).toBe('')
    expect(formatDate(undefined, 'en-US')).toBe('')
  })
})

describe('renderPostList', () => {
  const ROOT = 'https://b.example/'

  it('renders the empty state when given no posts', () => {
    const out = renderPostList([], 'en-US', ROOT)
    expect(out).toContain('class="empty-state"')
    expect(out).not.toContain('post-item')
  })

  it('links each post relative to the home page', () => {
    const out = renderPostList(
      [makePost({ slug: 'first' }), makePost({ slug: 'second' })],
      'en-US',
      ROOT,
    )
    expect(out).toContain('href="first/"')
    expect(out).toContain('href="second/"')
  })

  it('escapes post titles and excerpts', () => {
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

  it('has an excerpt paragraph only when the post has an excerpt', () => {
    expect(renderPostList([makePost()], 'en-US', ROOT)).not.toContain('<p>')
    expect(renderPostList([makePost({ excerpt: 'Short.' })], 'en-US', ROOT)).toContain(
      '<p>Short.</p>',
    )
  })

  it('keeps an empty <time> for a post with no publish date', () => {
    expect(renderPostList([makePost({ publishedAt: null })], 'en-US', ROOT)).toContain(
      'datetime=""',
    )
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
  it('shows every tag, escaped; nothing for no tags', () => {
    expect(renderTagList([])).toBe('')
    const out = renderTagList(['ai', '<script>'])
    expect(out).toContain('#ai')
    expect(out).not.toContain('<script>')
    expect(out).toContain('#&lt;script&gt;')
  })
})

describe('renderPoweredBy', () => {
  it('links to slopit.io', () => {
    expect(renderPoweredBy()).toContain('href="https://slopit.io')
  })
})

describe('renderParentSiteLink', () => {
  it('returns empty string when parentSiteUrl is unset', () => {
    expect(renderParentSiteLink(null, 'Main site', 'ltr')).toBe('')
    expect(renderParentSiteLink(undefined, 'Main site', 'ltr')).toBe('')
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

  it('uses the full URL verbatim as the href', () => {
    expect(renderParentSiteLink('https://www.example.com/about', 'Main site', 'ltr')).toContain(
      'href="https://www.example.com/about"',
    )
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
  it('strips a standalone <script> block, payload included', () => {
    const out = renderMarkdown('<script>alert(1)</script>')
    expect(out).not.toContain('<script')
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

  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,<script>alert(1)</script>'],
    ['vbscript:', 'vbscript:msgbox(1)'],
    ['file:', 'file:///etc/passwd'],
    ['JavaScript:', 'JavaScript:alert(1)'],
    ['DATA:', 'DATA:text/html,xss'],
  ])('blocks %s in a link href and keeps the visible text', (scheme, url) => {
    const out = renderMarkdown(`[label](${url})`)
    expect(out).not.toContain(scheme)
    expect(out).not.toContain('<a')
    expect(out).toContain('label')
  })

  // A clean data URL, so marked tokenizes it as an image and our renderer
  // override (not marked's URL tokenizer) is what drops it.
  it.each(['data:image/png;base64,iVBORw0KGgo=', 'javascript:alert(1)'])(
    'drops an image whose src is %s',
    (url) => {
      const out = renderMarkdown(`![alt](${url})`)
      expect(out).not.toContain('<img')
      expect(out).not.toContain(url)
    },
  )

  it.each([
    'http://example.com',
    'https://example.com/path?q=1',
    'mailto:hi@example.com',
    '/foo/bar',
    '#section',
    '//example.com/img.png',
  ])('preserves a link to %s', (url) => {
    expect(renderMarkdown(`[site](${url})`)).toContain(`<a href="${url}">site</a>`)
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

describe('renderMarkdown — YouTube embeds', () => {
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

describe('renderMarkdown — Instagram and TikTok posts', () => {
  const IG = 'https://www.instagram.com'
  const TT = 'https://www.tiktok.com'
  const ID = '7300000000000000001'
  const PLAYER = `${TT}/player/v1/${ID}?autoplay=0`

  it.each([
    [`${IG}/p/DAb_d-fGhIj/`, `${IG}/p/DAb_d-fGhIj/`, `${IG}/p/DAb_d-fGhIj/embed/`],
    [
      'https://instagram.com/reel/DAbCdEfGhIj?igsh=MzRl%3D%3D&utm_source=x#top',
      `${IG}/reel/DAbCdEfGhIj/`,
      `${IG}/reel/DAbCdEfGhIj/embed/`,
    ],
    [`${IG}/reels/DAbCdEfGhIj/`, `${IG}/reel/DAbCdEfGhIj/`, `${IG}/reel/DAbCdEfGhIj/embed/`],
    [`${TT}/@some.cook_1/video/${ID}`, `${TT}/@some.cook_1/video/${ID}`, PLAYER],
    [
      `https://tiktok.com/@cook/photo/${ID}/?is_from_webapp=1&q="><b>`,
      `${TT}/@cook/photo/${ID}`,
      PLAYER,
    ],
  ])('%s: a link to the clean original, and nothing that loads by itself', (url, href, embed) => {
    const out = renderMarkdown(`Intro.\n\n${url}\n\nOutro.`)
    expect(out).toContain(`data-embed="${embed}"`)
    expect(out).toContain(`href="${href}"`)
    expect(out).toContain('noreferrer')
    expect(out).not.toMatch(/<(?:iframe|script|img|link)\b|\ssrc=/)
  })

  it.each([
    ['plain http', 'http://www.instagram.com/p/DAbCdEfGhIj/'],
    ['a look-alike host', 'https://www.instagram.com.evil.example/p/DAbCdEfGhIj/'],
    ['a login before the host', 'https://www.instagram.com@evil.example/p/DAbCdEfGhIj/'],
    ['another port', 'https://www.instagram.com:8443/p/DAbCdEfGhIj/'],
    ['a path that climbs', `${IG}/p/../accounts/login/`],
    ['more path after the code', `${IG}/p/DAbCdEfGhIj/embed/`],
    ['an encoded character in the code', `${IG}/p/DAb%22GhIj/`],
    ['an Instagram profile', `${IG}/some.cook/`],
    ['an Instagram share link', `${IG}/share/reel/BAbCdEfGhI/`],
    ['a TikTok short link', 'https://vm.tiktok.com/ZMabc1234/'],
    ['a TikTok /t/ link', `${TT}/t/ZTabc1234/`],
    ['a TikTok id that is not a number', `${TT}/@cook/video/73000000000000000x1`],
    ['a TikTok id that is too long', `${TT}/@cook/video/${ID}00`],
    ['a TikTok URL without a handle', `${TT}/video/${ID}`],
    ['text on the same line', `Watch: ${IG}/reel/DAbCdEfGhIj/`],
    ['a second line in the paragraph', `${IG}/reel/DAbCdEfGhIj/\nmore words`],
    ['a markdown link', `[the Reel](${IG}/reel/DAbCdEfGhIj/)`],
  ])('keeps %s as a normal link', (_label, md) => {
    const out = renderMarkdown(md)
    expect(out).toContain('<a href="http')
    expect(out).not.toContain('data-embed')
  })

  it("still strips the sites' own embed code", () => {
    const out = renderMarkdown(
      `<blockquote class="instagram-media"></blockquote><script src="//www.instagram.com/embed.js"></script>\n\n<iframe src="${PLAYER}"></iframe>`,
    )
    expect(out).not.toMatch(/instagram|tiktok/)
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
  })

  it.each(['https://b.example.com', 'https://b.example.com/'])(
    'baseUrl %s: ends in one slash, and so does the canonical URL',
    (baseUrl) => {
      // The renderer's baseUrl is also the user-facing blog URL (returned
      // as blog_url and shown in onboarding). Without a trailing slash the
      // browser at /b/<id> resolves the relative style.css href against
      // /b/, so CSS 404s. Normalizing here means callers can pass either
      // form and both renderer.baseUrl and canonical URLs end up correct.
      const { blog } = createBlog(store, {})
      const renderer = createRenderer({ store, outputDir, baseUrl })
      expect(renderer.baseUrl).toBe('https://b.example.com/')

      renderer.renderPost(blog.id, makePost({ blogId: blog.id, slug: 's1' }))
      const html = readFileSync(join(outputDir, blog.id, 's1', 'index.html'), 'utf8')
      expect(html).not.toContain('//s1/')
      expect(html).toMatch(/<link rel="canonical" href="https:\/\/b\.example\.com\/s1\/"/)
    },
  )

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
    expect(llms).toContain('- [First Post](https://b.example.com/first/): Hand-curated SEO desc.')
  })

  it('lists the post in feed.xml with its URL and rendered body', () => {
    const { blog } = createBlog(store, { name: 'phase2-rss' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    createPost(store, renderer, blog.id, { title: 'X Post', slug: 'xp', body: '**Body.**' })

    const feed = readFileSync(join(outputDir, blog.id, 'feed.xml'), 'utf8')
    expect(feed.match(/<item>/g)).toHaveLength(1)
    expect(feed).toContain('<title>X Post</title>')
    expect(feed).toContain('<link>https://b.example.com/xp/</link>')
    expect(feed).toContain('<strong>Body.</strong>')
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

  it('Instagram and TikTok posts: the page loads one only on a press; feed.xml and <slug>.md keep the URL', () => {
    const { blog } = createBlog(store, { name: 'social' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    const read = (...path: string[]) => readFileSync(join(outputDir, blog.id, ...path), 'utf8')
    const url = 'https://www.instagram.com/reel/DAbCdEfGhIj/?igsh=dropme'
    createPost(store, renderer, blog.id, { title: 'Plain', slug: 'plain', body: 'No embed.' })
    createPost(store, renderer, blog.id, {
      title: 'Soup',
      slug: 'soup',
      body: `Hi.\n\n${url}\n\nSalt it.`,
    })

    for (const copy of [read('feed.xml'), read('soup.md')]) {
      expect(copy).toContain(url)
      expect(copy).not.toMatch(/<iframe|data-embed/)
    }

    const page = read('soup', 'index.html')
    expect(page).not.toContain('<iframe')
    const scriptTag = /<script\b[^>]*\sdata-load=[^>]*>([\s\S]*?)<\/script>/
    const script = scriptTag.exec(page)![1]
    expect(read('plain', 'index.html')).not.toMatch(scriptTag)

    // Just enough of a page to run the script and press the button.
    const shown: Record<string, unknown>[] = []
    const show = (child: Record<string, unknown>) => shown.push(child)
    let press = () => {}
    const element = (tag: string): Record<string, unknown> => {
      const el: Record<string, unknown> = {
        tag,
        dataset: { load: '', hide: '', open: '', site: 'Instagram', embed: 'the post' },
        style: {},
        addEventListener: (_type: string, listener: () => void) => (press = listener),
        querySelector: element,
        setAttribute: (name: string, value: string) => (el[name] = value),
        removeAttribute: () => {},
        prepend: show,
        append: show,
        remove: () => shown.splice(shown.indexOf(el), 1),
      }
      return el
    }
    runInNewContext(script, {
      document: {
        currentScript: element('script'),
        querySelectorAll: () => [element('p')],
        createElement: element,
      },
    })
    const closed = [{ tag: 'button', 'aria-expanded': 'false' }]
    const open = [
      { tag: 'button', 'aria-expanded': 'true' },
      { tag: 'iframe', src: 'the post', referrerPolicy: 'no-referrer' },
    ]
    expect(shown).toMatchObject(closed)
    // Load, hide, then load again: the same button, and never a second frame.
    for (const state of [open, closed, open]) {
      press()
      expect(shown).toMatchObject(state)
    }
  })

  it('a description derived from the body never shows a social post URL', () => {
    const { blog } = createBlog(store, { name: 'social-seo' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    const url = 'https://www.instagram.com/reel/DAbCdEfGhIj/?igsh=dropme'
    const body = `For two glasses.\n\n${url}\n\nBlend until smooth.`
    createPost(store, renderer, blog.id, { title: 'Lassi', slug: 'lassi', body })
    // Nothing but the post: no excerpt, so the description comes from the body again.
    createPost(store, renderer, blog.id, { title: 'Reel', slug: 'reel', body: url })

    // Meta tags and JSON-LD, "More from this blog", the home page's excerpts.
    for (const file of ['lassi/index.html', 'reel/index.html', 'index.html', 'llms.txt']) {
      expect(readFileSync(join(outputDir, blog.id, file), 'utf8'), file).not.toContain('dropme')
    }
    expect(readFileSync(join(outputDir, blog.id, 'lassi', 'index.html'), 'utf8')).toContain(
      'content="For two glasses. Blend until smooth."',
    )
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

  it('gives a draft post page an empty date and no .md link (it has no .md file)', () => {
    const { blog } = createBlog(store, { name: 'heads-draft' })
    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderPost(
      blog.id,
      makePost({ blogId: blog.id, slug: 'dd', status: 'draft', publishedAt: null }),
    )

    const html = readFileSync(join(outputDir, blog.id, 'dd', 'index.html'), 'utf8')
    expect(html).toContain('datetime=""')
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

describe('createRenderer — trusted interactive attachment', () => {
  // A number no output holds for any other reason.
  const PROGRAM_MARKER = '987654321'
  const versionId = `sha256:${'0123456789abcdef'.repeat(4)}`
  // Synthetic, with markup and a link in the author's text.
  const trusted: TrustedAttachment = {
    versionId,
    attachment: {
      version: 1,
      title: '<img src=x onerror=alert(1)> https://evil.test',
      summary: 'Compare [two](https://evil.test) plans. ]]></p><script>x</script>',
      asOf: '2026-12-01',
      assumptions: ['Made-up `prices`.', '# Rounded to whole cents.'],
      inputs: [{ label: 'Seats | *x*', unit: 'seats', min: 1, max: 600, step: 1, initial: 100 }],
      outputs: [{ label: 'Difference', unit: 'USD', view: 'number', decimals: 2 }],
      diagram: {
        nodes: [
          { label: 'Waiting', x: 0, y: 0, output: 0 },
          { label: 'Total', x: 1, y: 0, output: 0 },
        ],
        edges: [{ from: 1, to: 0 }],
      },
      // Doesn't give the example values, which rendering never checks.
      program: `add x0 ${PROGRAM_MARKER}\nreturn r0`,
      examples: [
        { xs: [100], ys: [-5] },
        { xs: [600], ys: [1500] },
      ],
    },
  }

  let dir: string
  let store: Store
  let blogId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
    blogId = createBlog(store, { name: 'tools' }).blog.id
    const seed = createRenderer({ store, outputDir: join(dir, 'seed'), baseUrl: 'https://b.test' })
    setFact(store, seed, blogId, 'price', { value: '$5' })
    for (const post of [
      { slug: 'tool', body: '## Claim\n\nThe article.' },
      { slug: 'fact', body: 'It costs {{fact:price}}.' },
      { slug: 'hello', body: 'Hello.' },
      { slug: 'hallo', body: 'Hallo.', translationOf: 'hello', language: 'de' },
      { slug: 'draft', body: 'Not live.', status: 'draft' as const },
      { slug: 'entwurf', body: 'Privat.', language: 'de', status: 'draft' as const },
    ]) {
      createPost(store, seed, blogId, { title: `Post ${post.slug}`, ...post })
    }
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** Every file of a full render of the blog, by path. */
  const renderAll = (name: string, config: Partial<RendererConfig> = {}) => {
    const outputDir = join(dir, name)
    const r = createRenderer({ store, outputDir, baseUrl: 'https://b.test', ...config })
    for (const slug of ['tool', 'fact', 'hello', 'hallo', 'draft']) {
      r.renderPost(blogId, getPost(store, blogId, slug))
    }
    r.renderBlog(blogId)
    r.renderBlogPosts(blogId)
    return filesIn(name)
  }
  const filesIn = (name: string) => {
    const root = join(dir, name, blogId)
    const paths = readdirSync(root, { recursive: true, encoding: 'utf8' })
    return new Map(
      paths
        .filter((p) => statSync(join(root, p)).isFile())
        .map((p) => [p, readFileSync(join(root, p), 'utf8')]),
    )
  }
  const text = (html: string) => html.replace(/<[^>]*>/g, '')
  const rows = (html: string) =>
    [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, row]) =>
      [...row.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map(([, cell]) => text(cell)),
    )
  /** The Markdown table numbers every row; the page only does when names are unclear. */
  const unnumbered = (table: string[][]) =>
    table.map(([name, ...values]) => [name.replace(/^(?:In|Out)put \d+: /, ''), ...values])
  const items = (html: string) =>
    [...html.matchAll(/<li>(.*?)<\/li>/g)].map(([, item]) => text(item))
  const sectionOf = (page: string) =>
    /<section(?=[^>]*\sclass="tool-fallback")[^>]*>[\s\S]*?<\/section>/.exec(page)![0]
  /** For comparing files where only the amount of whitespace may differ. */
  const squash = (content: string) => content.replace(/\s+/g, ' ')
  const plainMarked = new Marked()
  /** Another site's reader: unlike ours, it removes nothing before parsing. */
  const readAsWritten = (md: string) => plainMarked.parse(md, { async: false })
  /** A whole `.md` twin below its frontmatter, read by a real parser. */
  const article = (md: string, read: (md: string) => string = renderMarkdown) =>
    read(md.slice(md.indexOf('\n---\n') + 5))

  it('adds only its static view, to that post alone, and never the program', () => {
    const plain = renderAll('plain')
    const asked = new Set<string>()
    const withTool = renderAll('tool', {
      // Says yes to everything: which posts may carry one is core's rule.
      trustedAttachment: (post) => {
        asked.add(post.slug)
        return trusted
      },
    })
    expect([...asked]).toEqual(['tool'])
    expect([...withTool.keys()].sort()).toEqual([...plain.keys()].sort())
    const changed = [...withTool.keys()].filter((p) => withTool.get(p) !== plain.get(p)).sort()
    expect(changed).toEqual(['feed.xml', 'lang/en/feed.xml', 'tool.md', 'tool/index.html'])
    for (const [path, content] of withTool) expect(content, path).not.toContain(PROGRAM_MARKER)

    // Page: one section, and nothing else on it moved (no script, no asset).
    const page = withTool.get('tool/index.html')!
    const section = sectionOf(page)
    expect(squash(page.replace(section, ''))).toBe(squash(plain.get('tool/index.html')!))
    expect(section).not.toMatch(/<(script|img|a|link|style|iframe)\b/)
    expect(section).toContain('&lt;img src=x onerror=alert(1)&gt;')
    // The launch script locates a heading and checks the displayed version.
    expect(section).toMatch(/<h3\b/)
    expect(
      /<details class="tool-version">.*?<code>([^<]*)<\/code><\/details>\s*<\/section>$/.exec(
        section,
      )?.[1],
    ).toBe(versionId)
    // The theme scrolls this box sideways on a narrow screen, so the
    // keyboard must reach it.
    const tableParent = /<div\b([^>]*)>\s*<table\b/.exec(section)?.[1]
    expect(tableParent).toMatch(/\sclass\s*=\s*"(?:[^"]*\s)?table-scroll[\s"]/)
    expect(tableParent).toMatch(/\stabindex\s*=\s*"0"/)

    // Twin: the article as before, then the same content.
    const md = withTool.get('tool.md')!
    expect(md.startsWith(plain.get('tool.md')!)).toBe(true)
    const twin = article(md)
    expect(twin).not.toMatch(/<(script|img|a|h1|code|em)\b/)
    expect(twin).toContain(versionId)
    expect(rows(section)).toEqual([
      ['Quantity', 'Example 1 (starting values)', 'Example 2'],
      ['Seats | *x* (seats)', '100', '600'],
      ['Difference (USD)', '-0.05', '15.00'],
    ])
    expect(rows(twin).map(([name]) => name)).toEqual([
      'Quantity',
      'Input 1: Seats | *x* (seats)',
      'Output 1: Difference (USD)',
    ])
    expect(unnumbered(rows(twin))).toEqual(rows(section))
    expect(items(section)).toContain('From point 2 to point 1: Total to Waiting')
    expect(items(twin)).toEqual(items(section))

    // Feeds: one paragraph with no markup and no link in it.
    for (const path of ['feed.xml', 'lang/en/feed.xml']) {
      const feed = withTool.get(path)!
      const line = /<p>[^<]*\(Publisher assumptions as of 2026-12-01\)<\/p>/.exec(feed)![0]
      expect(squash(feed.replace(line, '')), path).toBe(squash(plain.get(path)!))
      expect(line, path).not.toContain('://')
    }
  })

  const setBody = (body: string) => {
    const idle = createRenderer({ store, outputDir: join(dir, 'idle'), baseUrl: 'https://b.test' })
    updatePost(store, idle, blogId, 'tool', { body })
  }

  it('renders the stored post, never an earlier copy or one taken down since', () => {
    const retained = getPost(store, blogId, 'tool')
    setBody('The new article.')
    const approved = currentArticleRevision(store, blogId, retained.id)
    // Looks only at the stored post, so core must not use the older copy.
    const trustedAttachment = (post: Post) =>
      currentArticleRevision(store, post.blogId, post.id) === approved ? trusted : null
    const r = createRenderer({
      store,
      outputDir: join(dir, 'stale'),
      baseUrl: 'https://b.test',
      trustedAttachment,
    })
    const fresh = renderAll('fresh', { trustedAttachment })
    r.renderPost(blogId, retained)
    r.renderPostMarkdown(blogId, retained)
    for (const path of ['tool/index.html', 'tool.md', 'feed.xml']) {
      const content = filesIn('stale').get(path)
      expect(content, path).toBe(fresh.get(path))
      expect(content, path).toContain('The new article.')
      expect(content, path).toContain('ssumptions as of')
    }

    updatePost(store, r, blogId, 'tool', { status: 'draft' })
    r.renderPost(blogId, retained)
    r.renderPostMarkdown(blogId, retained)
    expect(filesIn('stale').has('tool/index.html')).toBe(false)
    expect(filesIn('stale').has('tool.md')).toBe(false)
  })

  const newer = { ...trusted, versionId: `sha256:${'f'.repeat(64)}` }
  it.each<[string, TrustedAttachment | null, string?]>([
    ['another version is approved', newer],
    ['the tool is withdrawn', null],
    ['the post is edited and approved again', newer, 'The new article.'],
  ])('a render overtaken by a newer one leaves nothing stale: %s', (_, next, body) => {
    // The page, its twin, feed.xml and lang/en/feed.xml ask in turn. Each
    // time, one of them holds its old answer while another connection
    // renders the change in full.
    for (let pause = 1; pause <= 4; pause++) {
      let approved: TrustedAttachment | null = trusted
      const resolve = () => approved
      setBody('The article.')
      renderAll('live', { trustedAttachment: resolve })

      let asked = 0
      const overtaken = liveRenderer(() => {
        const answer = approved
        if (++asked === pause) {
          if (body !== undefined) setBody(body)
          approved = next
          const other = createStore({ dbPath: join(dir, 'test.db') })
          renderAll('live', { store: other, trustedAttachment: resolve })
          other.close()
        }
        return answer
      })
      overtaken.renderPost(blogId, getPost(store, blogId, 'tool'))
      expect(asked, `paused at ${pause}`).toBeGreaterThanOrEqual(pause)
      expect(filesIn('live'), `paused at ${pause}`).toEqual(
        renderAll('fresh', { trustedAttachment: resolve }),
      )
    }
  })

  it.each<[string, (other: Store, r: MutationRenderer) => unknown]>([
    // Another process commits the deletion first and redraws the blog after it.
    ['only its row', (other) => other.db.prepare("DELETE FROM posts WHERE slug = 'tool'").run()],
    ['its row and files', (other, r) => deletePost(other, r, blogId, 'tool')],
  ])('a sibling deleted mid-render does not cancel a scheduled post: %s', (_, remove) => {
    const trustedAttachment = (post: Post) => (post.slug === 'tool' ? trusted : null)
    renderAll('live', { trustedAttachment })
    const config = { outputDir: join(dir, 'live'), baseUrl: 'https://b.test', trustedAttachment }
    let deleted = false
    const r = createRenderer({
      ...config,
      store,
      // Like the hosted hook: looks up the post of a page that shows a tool.
      postprocessHtml: (html, id) => {
        if (!html.includes(versionId)) return html
        if (!deleted) {
          deleted = true
          const other = createStore({ dbPath: join(dir, 'test.db') })
          remove(other, createRenderer({ ...config, store: other }))
          other.close()
        }
        getPost(store, id, 'tool')
        return html
      },
    })
    const hour = 3_600_000
    createPost(store, r, blogId, {
      title: 'Later',
      slug: 'later',
      body: 'Soon.',
      publishAt: new Date(Date.now() + hour).toISOString(),
    })

    const result = publishDuePosts(store, () => r, { now: new Date(Date.now() + 2 * hour) })
    expect(deleted).toBe(true)
    expect(result).toEqual({ published: [{ blogId, slug: 'later' }], failed: [], rescheduled: [] })
    expect(getPost(store, blogId, 'later').status).toBe('published')
    const hello = filesIn('live').get('hello/index.html')
    expect(hello).toContain('../later/')
    expect(hello).not.toContain('../tool/')
  })

  it.each([
    ['at once when nothing changed', false, 1],
    ['after a few tries when the posts keep changing', true, 4],
  ])('a real page error is thrown %s', (_, changing, tries) => {
    let calls = 0
    const r = createRenderer({
      store,
      outputDir: join(dir, 'broken'),
      baseUrl: 'https://b.test',
      trustedAttachment: () => null,
      postprocessHtml: () => {
        calls++
        if (changing) {
          store.db.prepare("UPDATE posts SET title = ? WHERE slug = 'hello'").run(`Title ${calls}`)
        }
        throw new Error('broken page')
      },
    })
    expect(() => r.renderBlog(blogId)).toThrow(/^broken page$/)
    expect(calls).toBe(tries)
    expect(existsSync(join(dir, 'broken'))).toBe(false)
  })

  it('gives a revision only to an exact copy of the stored post', () => {
    const post = getPost(store, blogId, 'tool')
    const current = currentArticleRevision(store, blogId, post.id)
    expect(current).not.toBeNull()
    expect(renderedArticleRevision(store, post)).toBe(current)
    const changes: Partial<Post>[] = [
      { title: 'Other' },
      { body: 'Other.' },
      { slug: 'other' },
      { tags: ['other'] },
      { author: 'Other' },
      { publishedAt: '2020-01-01T00:00:00.000Z' },
      { updatedAt: '2020-01-01T00:00:00.000Z' },
    ]
    for (const change of changes) {
      const copy = { ...post, ...change }
      expect(renderedArticleRevision(store, copy), JSON.stringify(change)).toBeNull()
    }
  })

  // An open fence or HTML block runs to the end of the file, so it would take
  // the view in. Closing one that isn't open would start a fence or add text.
  // Each row: the body, what must close it, and the text the twin carries when
  // that is not the body itself.
  it.each<[string, string, string, string?]>([
    ['an open backtick fence', 'Run:\n\n```js\nconst a = 1', '\n```'],
    ['an open tilde fence holding shorter and other fences', '~~~~\n~~~\n```\ncode', '\n~~~~'],
    ['a closed fence', '```\ncode\n```', ''],
    ['an open fence inside a list item', '- ```\n  code', ''],
    ['an open comment', 'Text.\n<!-- a note\n\nmore', '\n-->'],
    ['a closed comment', 'Text.\n\n<!-- a note -->', ''],
    ['an open pre tag', 'Text.\n\n<PRE class="a">\none\n\ntwo', '\n</PRE>'],
    ['an open processing instruction', 'Text.\n\n<?php echo 1', '\n?>'],
    ['an open CDATA section', 'Text.\n\n<![CDATA[ a', '\n]]>'],
    ['an open declaration', 'Text.\n\n<!DOCTYPE html', '\n>'],
    ['a style block on its own', 'Hi.\n\n<style>a{}</style>\n\n```\ncode', '\n```'],
    // Open only for our own renderer, once it has removed the style block.
    ['a tilde fence around a style block', 'Hi.\n\n~<style></style>~~', '\n~~~', 'Hi.\n\n~~~'],
    ['the same, before more tildes', '~<style></style>~~\n\na ~~~ b', '\n~~~', '~~~\n\na ~~~ b'],
    ['a backtick fence around one', '``<style></style>`js\ncode', '\n```', '```js\ncode'],
    ['a comment around one', '<!-<style></style>- a note', '\n-->', '<!-- a note'],
    // The reverse: our renderer removes the iframe with the fence inside it.
    ['a fence open only as written', 'Hi.\n\n<iframe>\n\n~~~\n</iframe>', '', 'Hi.\n\n'],
  ])('its Markdown view stays outside the last block: %s', (_, body, end, kept = body) => {
    setBody(body)
    const plainMd = renderAll('plain').get('tool.md')!
    expect(plainMd.endsWith(`\n\n${body}\n`)).toBe(true)
    const frontmatter = plainMd.slice(0, -`${body}\n`.length)

    const withTool = renderAll('tool', { trustedAttachment: () => trusted })
    const section = sectionOf(withTool.get('tool/index.html')!)
    const md = withTool.get('tool.md')!
    // Nothing else is added: the view's own heading comes next.
    expect(md.startsWith(`${frontmatter}${kept}${end}\n\n## `)).toBe(true)
    for (const read of [renderMarkdown, readAsWritten]) {
      const twin = article(md, read)
      // Without the final newline: marked drops it after an HTML block when a
      // blank line follows, and between blocks it shows nothing.
      expect(twin.startsWith(read(`${kept}\n`).trimEnd())).toBe(true)
      const view = twin.slice(twin.lastIndexOf('<h2'))
      expect(view).not.toContain('<code')
      expect(view).toContain(versionId)
      expect(unnumbered(rows(view))).toEqual(rows(section))
      expect(items(view)).toEqual(items(section))
    }
    // Our reader sees the article as on the page, then the view at once.
    expect(article(md).slice(article(plainMd).length)).toMatch(/^<h2\b/)
  })

  it.each([
    // `</style>` would pair with the one in the code and drop the fence's end.
    ['the closing tag reopens a fence', '~~~~\n~~~\n<style>\n~~~~\n\n<style>\na'],
    // Without the inner script, the outer pieces spell a working one.
    [
      'the removal builds a script tag',
      '<iframe>\n\n~~~\n</iframe><scr<script></script>ipt>x</script>',
    ],
  ])('refuses a body no twin can carry, before writing the page: %s', (_, body) => {
    setBody(body)
    const outputDir = join(dir, 'refused')
    const r = createRenderer({
      store,
      outputDir,
      baseUrl: 'https://b.test',
      trustedAttachment: () => trusted,
    })
    expect(() => r.renderPost(blogId, getPost(store, blogId, 'tool'))).toThrow(
      /Close every code fence and HTML tag/,
    )
    expect(existsSync(join(outputDir, blogId, 'tool', 'index.html'))).toBe(false)
    expect(existsSync(join(outputDir, blogId, 'tool.md'))).toBe(false)
  })

  /** Writes to the files `renderAll('live')` made. */
  const liveRenderer = (trustedAttachment: RendererConfig['trustedAttachment']) =>
    createRenderer({
      store,
      outputDir: join(dir, 'live'),
      baseUrl: 'https://b.test',
      trustedAttachment,
    })

  // The tool is stopped, but the files still show it.
  it('a translation takes a stopped tool off every output of its target, even one that fails', () => {
    const plain = renderAll('plain')
    const plainMd = plain.get('tool.md')
    const before = renderAll('live', { trustedAttachment: () => trusted })
    expect(before.get('tool.md')).toContain(versionId)
    const r = liveRenderer(() => null)
    const translate = () =>
      createPost(store, r, blogId, {
        title: 'Werkzeug',
        slug: 'werkzeug',
        body: 'Der Artikel.',
        translationOf: 'tool',
        language: 'de',
      })

    // Fails at the last step, once every page is already written as a group's.
    let atFailure = new Map<string, string>()
    vi.spyOn(r, 'pruneLanguageHomes').mockImplementationOnce(() => {
      atFailure = filesIn('live')
      throw new Error('synthetic')
    })
    expect(translate).toThrow(/^synthetic$/)
    expect(atFailure.get('tool.md')).toBe(plainMd)
    expect(filesIn('live')).toEqual(plain)

    translate()
    const after = filesIn('live')
    expect(after.get('tool.md')).toBe(plainMd)
    for (const [path, content] of after) {
      expect(content, path).not.toContain(versionId)
      expect(content, path).not.toContain('Publisher assumptions')
    }
  })

  const german = { title: 'Werkzeug', slug: 'werkzeug', body: 'Der Artikel.', language: 'de' }

  it.each<[string, (r: MutationRenderer) => unknown]>([
    [
      'created as a draft',
      (r) => createPost(store, r, blogId, { ...german, translationOf: 'tool', status: 'draft' }),
    ],
    [
      'scheduled',
      (r) =>
        createPost(store, r, blogId, {
          ...german,
          translationOf: 'tool',
          publishAt: new Date(Date.now() + 86_400_000).toISOString(),
        }),
    ],
    [
      'an existing draft linked later',
      (r) => updatePost(store, r, blogId, 'entwurf', { translationOf: 'tool' }),
    ],
  ])('so does an unpublished translation, which stays private: %s', (_, translate) => {
    const plain = renderAll('plain')
    const renderWithTool = () => renderAll('live', { trustedAttachment: () => trusted })
    const before = renderWithTool()
    const r = liveRenderer(() => null)

    // Every read between the adoption and the first render fails in turn,
    // however many there are and in whatever order. The rows must go back
    // too, or the files left as they were are stale. Adoption is seen in the
    // target's row, not in the SQL that writes it. The last round runs out of
    // reads and fails the render instead, which ends the loop.
    const posts = () =>
      (['published', 'draft'] as const).map((status) => listPosts(store, blogId, { status }))
    const postsBefore = posts()
    const prepare = store.db.prepare.bind(store.db)
    const targetGroup = prepare("SELECT translation_group FROM posts WHERE slug = 'tool'").pluck()
    let failedReads = 0
    let rendering = false
    while (!rendering) {
      let left = failedReads + 1
      let failedAt = 'the first render'
      const beforeRead = (sql: string) => {
        if (rendering || targetGroup.get() === null || --left !== 0) return
        failedReads++
        failedAt = sql
        throw new Error('synthetic')
      }
      const prepareSpy = vi.spyOn(store.db, 'prepare').mockImplementation((sql: string) => {
        const statement = prepare(sql)
        const get = statement.get.bind(statement)
        const all = statement.all.bind(statement)
        statement.get = (...args) => {
          beforeRead(sql)
          return get(...args)
        }
        statement.all = (...args) => {
          beforeRead(sql)
          return all(...args)
        }
        return statement
      })
      const renderSpy = vi.spyOn(r, 'renderPost').mockImplementationOnce(() => {
        rendering = true
        throw new Error('synthetic')
      })
      expect(() => translate(r), `after ${failedReads} failed reads`).toThrow(/^synthetic$/)
      prepareSpy.mockRestore()
      renderSpy.mockRestore()
      expect(posts(), `rows after a failure at: ${failedAt}`).toEqual(postsBefore)
      // A failed read touches no file. A failed render redraws them all.
      expect(filesIn('live'), `files after a failure at: ${failedAt}`).toEqual(
        rendering ? plain : before,
      )
    }
    expect(failedReads, 'reads failed after the adoption').toBeGreaterThan(0)

    // Fails once the target's page, twin and feeds are already rewritten.
    renderWithTool()
    const renderPost = r.renderPost.bind(r)
    let atFailure = new Map<string, string>()
    vi.spyOn(r, 'renderPost').mockImplementationOnce((id, post) => {
      renderPost(id, post)
      atFailure = filesIn('live')
      throw new Error('synthetic')
    })
    expect(() => translate(r)).toThrow(/^synthetic$/)
    expect(atFailure).toEqual(plain)
    expect(filesIn('live')).toEqual(plain)

    // The same files as a blog with no tool: nothing of the draft's.
    renderWithTool()
    translate(r)
    expect(filesIn('live')).toEqual(plain)
  })

  it.each<[string, (r: MutationRenderer) => unknown]>([
    [
      'an ordinary edit',
      (r) => updatePost(store, r, blogId, 'tool', { body: 'New.', status: 'published' }),
    ],
    [
      'joining a translation group',
      (r) => updatePost(store, r, blogId, 'tool', { translationOf: 'hello', language: 'fr' }),
    ],
    [
      'a published translation',
      (r) => createPost(store, r, blogId, { ...german, translationOf: 'tool' }),
    ],
    [
      'a draft translation',
      (r) => createPost(store, r, blogId, { ...german, translationOf: 'tool', status: 'draft' }),
    ],
    [
      'a draft linked to it',
      (r) => updatePost(store, r, blogId, 'entwurf', { translationOf: 'tool' }),
    ],
  ])('an active tool refuses %s until its owner stops it', (_, write) => {
    let active = true
    const resolve = () => (active ? trusted : null)
    const files = renderAll('live', { trustedAttachment: resolve })
    const r = liveRenderer(resolve)
    const postRows = () => store.db.prepare('SELECT * FROM posts ORDER BY id').all()
    const rowsBefore = postRows()

    let refusal: unknown
    try {
      write(r)
    } catch (e) {
      refusal = mapErrorToEnvelope(e)
    }
    expect(refusal).toMatchObject({
      code: 'INTERACTIVE_TOOL_ACTIVE',
      statusHint: 409,
      details: { slug: 'tool' },
    })
    expect(postRows()).toEqual(rowsBefore)
    expect(filesIn('live')).toEqual(files)

    active = false
    write(r)
    expect(postRows()).not.toEqual(rowsBefore)
    for (const [path, content] of filesIn('live')) {
      expect(content, path).not.toContain(versionId)
      expect(content, path).not.toContain('Publisher assumptions')
    }
  })

  it.each<[string, (r: MutationRenderer) => unknown]>([
    ['unpublishing', (r) => updatePost(store, r, blogId, 'tool', { status: 'draft' })],
    ['deleting', (r) => deletePost(store, r, blogId, 'tool')],
  ])('an active tool never blocks %s its post, or work on other posts', (_, takeDown) => {
    renderAll('live', { trustedAttachment: () => trusted })
    const r = liveRenderer(() => trusted)
    updatePost(store, r, blogId, 'hello', { title: 'Hi' })
    updatePost(store, r, blogId, 'draft', { body: 'Still not live.' })
    expect(filesIn('live').get('tool.md')).toContain(versionId)

    takeDown(r)
    const files = filesIn('live')
    expect(files.has('tool/index.html')).toBe(false)
    expect(files.has('tool.md')).toBe(false)
    for (const [path, content] of files) {
      expect(content, path).not.toContain('Publisher assumptions')
    }
  })

  it('no other connection can approve a tool between the check and the write', () => {
    const other = new Database(join(dir, 'test.db'), { timeout: 0 })
    const couldWrite: boolean[] = []
    const r = liveRenderer(() => {
      if (store.db.inTransaction) {
        try {
          other.exec('BEGIN IMMEDIATE; ROLLBACK')
          couldWrite.push(true)
        } catch {
          couldWrite.push(false)
        }
      }
      return null
    })
    updatePost(store, r, blogId, 'tool', { title: 'New' })
    createPost(store, r, blogId, { ...german, translationOf: 'tool' })
    other.close()
    expect(couldWrite).toEqual([false, false])
  })

  it('a draft translation writes no file without a resolver, or when its target is a draft', () => {
    const outputDir = join(dir, 'idle')
    const config = { store, outputDir, baseUrl: 'https://b.test' }
    const draft = { ...german, status: 'draft' as const }
    createPost(store, createRenderer(config), blogId, { ...draft, translationOf: 'tool' })
    const withTool = createRenderer({ ...config, trustedAttachment: () => trusted })
    createPost(store, withTool, blogId, { ...draft, slug: 'privat', translationOf: 'draft' })
    expect(existsSync(outputDir)).toBe(false)
  })

  it.each([
    ['a shortened version id', { ...trusted, versionId: versionId.slice(0, -1) }],
    ['a digest without its prefix', { ...trusted, versionId: versionId.slice(7) }],
    [
      'an attachment that fails validation',
      { ...trusted, attachment: { ...trusted.attachment, asOf: '2026-02-30' } },
    ],
  ])('refuses %s before writing the page', (_, bad) => {
    const outputDir = join(dir, 'bad')
    const r = createRenderer({
      store,
      outputDir,
      baseUrl: 'https://b.test',
      trustedAttachment: () => bad,
    })
    expect(() => r.renderPost(blogId, getPost(store, blogId, 'tool'))).toThrow(
      /^(versionId|asOf) must be/,
    )
    expect(existsSync(join(outputDir, blogId, 'tool', 'index.html'))).toBe(false)
  })

  it.each([
    ['a\u200bb', 'a[U+200B]b'],
    ['\u0338ab', '[U+0338]ab'],
    ['\u{1f469}\u200d\u{1f4bb}', '\u{1f469}\u200d\u{1f4bb}'],
    ['\u0645\u06cc\u200c\u062e\u0648', '\u0645\u06cc\u200c\u062e\u0648'],
  ])('shows hidden characters and keeps real joiners (%j)', (title, shown) => {
    const { html, feedText } = renderFallback({
      versionId,
      attachment: { ...trusted.attachment, title },
    })
    const heading = /<h2\b[^>]*>([\s\S]*?)<\/h2>/.exec(html)![1]
    expect(text(heading).trim()).toBe(shown)
    expect(feedText.startsWith(`${shown} – `)).toBe(true)
  })

  it.each([
    ['an input and an output share a name', 'Total', 'Total'],
    ['a label poses as a row number', 'Output 1: Total', 'Cost'],
  ])('numbers the rows on the page too when %s', (_, input, output) => {
    const { html } = renderFallback({
      versionId,
      attachment: {
        ...trusted.attachment,
        inputs: [{ ...trusted.attachment.inputs[0], label: input, unit: 'USD' }],
        outputs: [{ ...trusted.attachment.outputs[0], label: output }],
      },
    })
    expect(rows(html).map(([name]) => name)).toEqual([
      'Quantity',
      `Input 1: ${input} (USD)`,
      `Output 1: ${output} (USD)`,
    ])
  })

  it('tells diagram points and outputs apart when their labels read the same', () => {
    // Different labels that become the same text in Markdown.
    const labels = ['A<B', 'A[U+003C]B']
    const { html, markdown } = renderFallback({
      versionId,
      attachment: {
        ...trusted.attachment,
        outputs: labels.map((label) => ({ label, unit: 'USD', view: 'number', decimals: 0 })),
        diagram: {
          nodes: labels.map((label, i) => ({ label, x: i, y: 0, output: 1 - i })),
          edges: [{ from: 1, to: 0 }],
        },
        program: 'return x0 x0',
        examples: [
          { xs: [100], ys: [1, 2] },
          { xs: [600], ys: [3, 4] },
        ],
      },
    })
    for (const view of [html, renderMarkdown(markdown)]) {
      const listed = items(view)
      for (const start of [
        'Point 1 (output 2): ',
        'Point 2 (output 1): ',
        'From point 2 to point 1: ',
      ]) {
        expect(listed.filter((item) => item.startsWith(start))).toHaveLength(1)
      }
      const names = rows(view).map(([name]) => name)
      expect(names.filter((name) => name.startsWith('Output 1: '))).toHaveLength(1)
      expect(names.filter((name) => name.startsWith('Output 2: '))).toHaveLength(1)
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

  it('lists published posts newest-first in the index, never drafts', () => {
    const { blog } = createBlog(store, { name: 'bb' })
    const insert = store.db.prepare(
      `INSERT INTO posts (id, blog_id, slug, title, body, status, published_at)
       VALUES (?, ?, ?, ?, 'x', ?, ?)`,
    )
    insert.run('p1', blog.id, 'first', 'First', 'published', '2025-01-01T00:00:00Z')
    insert.run('p2', blog.id, 'second', 'Second', 'published', '2025-02-01T00:00:00Z')
    insert.run('p3', blog.id, 'draft', 'Draft', 'draft', null)

    const renderer = createRenderer({ store, outputDir, baseUrl: 'https://b.example.com' })
    renderer.renderBlog(blog.id)

    const html = readFileSync(join(outputDir, blog.id, 'index.html'), 'utf8')
    expect(html.match(/>(First|Second|Draft)</g)).toEqual(['>Second<', '>First<'])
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
