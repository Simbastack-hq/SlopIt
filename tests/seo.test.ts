import { describe, it, expect } from 'vitest'
import {
  extractDescription,
  resolveDescription,
  resolveTitle,
  normalizeBaseUrl,
  buildJsonLd,
  buildSeoMeta,
  resolveShareImages,
} from '../src/rendering/seo.js'
import type { Post, Blog } from '../src/schema/index.js'

describe('extractDescription', () => {
  it('returns empty string for empty input', () => {
    expect(extractDescription('')).toBe('')
    expect(extractDescription('   \n\n   ')).toBe('')
  })

  it('strips ATX headings, keeps text', () => {
    expect(extractDescription('# Hello\n\nWorld.')).toBe('Hello World.')
    expect(extractDescription('### A heading\n\nBody.')).toBe('A heading Body.')
  })

  it('removes fenced code blocks entirely', () => {
    const input = 'Intro.\n\n```js\nconst x = 1\n```\n\nOutro.'
    expect(extractDescription(input)).toBe('Intro. Outro.')
  })

  it('replaces images with alt text and links with link text', () => {
    expect(extractDescription('![cat](x.png) is cute')).toBe('cat is cute')
    expect(extractDescription('See [the docs](url) for more.')).toBe('See the docs for more.')
  })

  it('removes emphasis markers', () => {
    expect(extractDescription('This is **bold** and _italic_ and `code`.')).toBe(
      'This is bold and italic and code.',
    )
  })

  it('strips list and blockquote markers', () => {
    expect(extractDescription('- one\n- two\n- three')).toBe('one two three')
    expect(extractDescription('> quoted\n> line')).toBe('quoted line')
    expect(extractDescription('1. first\n2. second')).toBe('first second')
  })

  it('collapses whitespace and trims', () => {
    expect(extractDescription('a   \n\n  b')).toBe('a b')
  })

  it('truncates on word boundary with ellipsis when over max', () => {
    const input = 'one two three four five six seven eight nine ten'
    const out = extractDescription(input, 20)
    expect(out.length).toBeLessThanOrEqual(20)
    expect(out.endsWith('…')).toBe(true)
    expect(out).not.toContain('  ')
    // Walks back to a word boundary, never cuts mid-word
    expect(out).toMatch(/^(?:\w+ )+\w*…$/)
  })

  it('returns full string when within max', () => {
    expect(extractDescription('short.', 160)).toBe('short.')
  })

  it('default max is 160 chars', () => {
    const input = 'x'.repeat(200)
    const out = extractDescription(input)
    expect(out.length).toBeLessThanOrEqual(160)
    expect(out.endsWith('…')).toBe(true)
  })
})

const baseDate = '2026-05-01T12:34:56Z'

const basePost: Post = {
  id: 'p1',
  blogId: 'b1',
  title: 'Title',
  slug: 'title',
  body: 'Hello world.',
  status: 'published',
  tags: [],
  publishedAt: baseDate,
  createdAt: baseDate,
  updatedAt: baseDate,
}

describe('resolveDescription', () => {
  // seoDescription → excerpt → body; blank counts as absent at every step.
  it.each<[string, Partial<Post>, string]>([
    ['seoDescription wins, trimmed', { seoDescription: '  SEO.  ', excerpt: 'No.' }, 'SEO.'],
    ['no seoDescription → excerpt', { excerpt: 'Curated.' }, 'Curated.'],
    ['empty seoDescription → excerpt', { seoDescription: '', excerpt: 'Curated.' }, 'Curated.'],
    ['blank seoDescription → excerpt', { seoDescription: ' \n', excerpt: 'Curated.' }, 'Curated.'],
    ['blank excerpt → body', { excerpt: '   ' }, 'Hello world.'],
    ['neither → body', {}, 'Hello world.'],
    ['all blank → empty', { seoDescription: '', excerpt: '   ', body: '   ' }, ''],
  ])('%s', (_, fields, expected) => {
    expect(resolveDescription({ ...basePost, ...fields })).toBe(expected)
  })
})

describe('resolveTitle', () => {
  it.each([
    ['set, trimmed', '  Custom SEO Title  ', 'Custom SEO Title'],
    ['absent', undefined, 'Title'],
    ['empty', '', 'Title'],
    ['blank', '   \t  ', 'Title'],
  ])('seoTitle %s', (_, seoTitle, expected) => {
    expect(resolveTitle({ ...basePost, seoTitle })).toBe(expected)
  })
})

describe('normalizeBaseUrl', () => {
  it('strips exactly one trailing slash and keeps the path', () => {
    expect(normalizeBaseUrl('https://x.com')).toBe('https://x.com')
    expect(normalizeBaseUrl('https://x.com/blog/')).toBe('https://x.com/blog')
    expect(normalizeBaseUrl('https://x.com//')).toBe('https://x.com/')
  })
})

const minimalBlog: Blog = {
  id: 'b1',
  name: 'My Blog',
  title: null,
  theme: 'minimal',
  createdAt: '2026-04-01T00:00:00Z',
  parentSiteUrl: null,
  accentColor: null,
  logoUrl: null,
  faviconUrl: null,
  language: 'en',
}

const minimalPost: Post = {
  id: 'p1',
  blogId: 'b1',
  title: 'Post Title',
  slug: 'post-title',
  body: 'Hello world.',
  status: 'published',
  tags: [],
  publishedAt: baseDate,
  createdAt: baseDate,
  updatedAt: baseDate,
}

const canonical = 'https://blog.slopit.io/post-title/'

describe('buildJsonLd', () => {
  const render = (fields: Partial<Post> = {}) =>
    buildJsonLd({
      post: { ...minimalPost, ...fields },
      blog: minimalBlog,
      canonicalUrl: canonical,
    })
  const jsonLd = (fields: Partial<Post> = {}) => {
    const block = /^<script type="application\/ld\+json">(.*)<\/script>$/s.exec(render(fields))
    return JSON.parse(block![1]) as Record<string, unknown>
  }

  it('is a BlogPosting script block; optional keys are absent without source data', () => {
    // Blank SEO fields count as absent
    const json = jsonLd({ seoTitle: '   ', seoDescription: '   ' })
    expect(json).toMatchObject({
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: 'Post Title',
      description: 'Hello world.',
      datePublished: baseDate,
      mainEntityOfPage: canonical,
    })
    for (const key of ['dateModified', 'author', 'image', 'keywords']) {
      expect(json).not.toHaveProperty(key)
    }
  })

  it('emits dateModified when updatedAt differs from publishedAt', () => {
    expect(jsonLd({ updatedAt: '2026-05-02T00:00:00Z' }).dateModified).toBe('2026-05-02T00:00:00Z')
  })

  it('emits author as a Person; a blank author is absent', () => {
    expect(jsonLd({ author: 'Jane Doe' }).author).toEqual({ '@type': 'Person', name: 'Jane Doe' })
    expect(jsonLd({ author: '   ' })).not.toHaveProperty('author')
  })

  it('emits keywords as comma-joined when tags set', () => {
    expect(jsonLd({ tags: ['ai', 'agents', 'slop'] }).keywords).toBe('ai,agents,slop')
  })

  it('escapes </script> in title without breaking the script block', () => {
    const title = 'evil </script><script>alert(1) & more'
    // The closing script tag at the end is the only one
    expect(render({ title }).match(/<\/script>/g)).toHaveLength(1)
    // Round-trip recovers the original
    expect(jsonLd({ title }).headline).toBe(title)
  })

  it('headline and description follow the shared fallback chains', () => {
    const json = jsonLd({ seoTitle: 'SEO title', seoDescription: 'SEO desc.', excerpt: 'No.' })
    expect(json).toMatchObject({ headline: 'SEO title', description: 'SEO desc.' })
  })
})

describe('buildSeoMeta', () => {
  it('always emits og:title, og:type, og:url and og:site_name', () => {
    const post: Post = { ...minimalPost, seoTitle: '   ' }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain('<meta property="og:title" content="Post Title">')
    expect(out).toContain('<meta property="og:type" content="article">')
    expect(out).toContain(`<meta property="og:url" content="${canonical}">`)
    expect(out).toContain('<meta property="og:site_name" content="My Blog">')
  })

  it('uses seoTitle when present', () => {
    const post: Post = { ...minimalPost, seoTitle: 'Custom SEO Title' }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain('<meta property="og:title" content="Custom SEO Title">')
    // Twitter title also uses the same source
    expect(out).toContain('<meta name="twitter:title" content="Custom SEO Title">')
  })

  it('puts the resolved description in all three description tags', () => {
    const post: Post = { ...minimalPost, seoDescription: '', excerpt: 'Curated.' }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain('<meta name="description" content="Curated.">')
    expect(out).toContain('<meta property="og:description" content="Curated.">')
    expect(out).toContain('<meta name="twitter:description" content="Curated.">')
  })

  it('uses summary_large_image card and og:image when coverImage set', () => {
    const post: Post = { ...minimalPost, coverImage: 'https://blog.slopit.io/_media/abc.png' }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain('<meta name="twitter:card" content="summary_large_image">')
    expect(out).toContain(
      '<meta property="og:image" content="https://blog.slopit.io/_media/abc.png">',
    )
    expect(out).toContain(
      '<meta name="twitter:image" content="https://blog.slopit.io/_media/abc.png">',
    )
    expect(out).toContain('<meta property="og:image:alt" content="Post Title">')
  })

  it('uses summary card and omits og:image without coverImage', () => {
    const out = buildSeoMeta({ post: minimalPost, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain('<meta name="twitter:card" content="summary">')
    expect(out).not.toContain('og:image')
    expect(out).not.toContain('twitter:image')
  })

  it('emits article:published_time and skips article:modified_time when equal', () => {
    const out = buildSeoMeta({ post: minimalPost, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain(`<meta property="article:published_time" content="${baseDate}">`)
    expect(out).not.toContain('article:modified_time')
  })

  it('emits article:modified_time when updatedAt differs', () => {
    const post: Post = { ...minimalPost, updatedAt: '2026-05-02T00:00:00Z' }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain('<meta property="article:modified_time" content="2026-05-02T00:00:00Z">')
  })

  it('emits author meta and article:author when author set', () => {
    const post: Post = { ...minimalPost, author: 'Jane Doe' }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain('<meta name="author" content="Jane Doe">')
    expect(out).toContain('<meta property="article:author" content="Jane Doe">')
  })

  it('emits article:tag per tag', () => {
    const post: Post = { ...minimalPost, tags: ['ai', 'agents'] }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain('<meta property="article:tag" content="ai">')
    expect(out).toContain('<meta property="article:tag" content="agents">')
  })

  it('escapes HTML special chars in user-controlled values', () => {
    const post: Post = { ...minimalPost, title: 'evil <script>x</script>' }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).not.toContain('<script>x</script>')
    expect(out).toContain('&lt;script&gt;x&lt;/script&gt;')
  })

  it('omits description tags when body and seoDescription are empty', () => {
    const post: Post = { ...minimalPost, body: '   ', seoDescription: '   ' }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).not.toContain('<meta name="description"')
    expect(out).not.toContain('og:description')
    expect(out).not.toContain('twitter:description')
  })

  it('omits author tags when post.author is whitespace-only', () => {
    const post: Post = { ...minimalPost, author: '   ' }
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).not.toContain('<meta name="author"')
    expect(out).not.toContain('article:author')
  })
})

describe('resolveShareImages', () => {
  const ID = '3mlRiF-LeMc'
  const MAXRES = `https://i.ytimg.com/vi/${ID}/maxresdefault.jpg`
  const HQ = `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`
  const images = (body: string, coverImage?: string) =>
    resolveShareImages({ ...minimalPost, body, coverImage }, canonical)

  it('is the cover alone when one is set, even with a video in the body', () => {
    expect(images(`https://youtu.be/${ID}`, 'https://cdn.example/c.png')).toEqual([
      'https://cdn.example/c.png',
    ])
  })

  it.each([
    `https://youtu.be/${ID}`,
    `https://www.youtube.com/watch?v=${ID}&t=90`,
    `https://www.youtube.com/shorts/${ID}`,
  ])('without a cover, is the thumbnail of a bare YouTube URL (%s): maxres, then hq', (url) => {
    expect(images(`Intro.\n\n${url}\n\nOutro.`)).toEqual([MAXRES, HQ])
  })

  it('uses the first video when there are several', () => {
    expect(images(`https://youtu.be/${ID}\n\nhttps://youtu.be/aaaaaaaaaaa`)).toEqual([MAXRES, HQ])
  })

  it.each([
    ['a markdown link', `[watch](https://youtu.be/${ID})`],
    ['a URL with text on the same line', `Watch https://youtu.be/${ID}`],
    ['a URL in a code fence', '```\nhttps://youtu.be/' + ID + '\n```'],
    ['a malformed id', 'https://youtu.be/short'],
  ])('ignores %s — only what renders as a player counts', (_label, body) => {
    expect(images(body)).toEqual([])
  })

  it('prefers the video over an image earlier in the body', () => {
    expect(images(`![a](https://cdn.example/a.png)\n\nhttps://youtu.be/${ID}`)).toEqual([
      MAXRES,
      HQ,
    ])
  })

  it('falls back to the first body image, made absolute against the post URL', () => {
    expect(images('![a](https://cdn.example/a.png)\n\n![b](https://cdn.example/b.png)')).toEqual([
      'https://cdn.example/a.png',
    ])
    expect(images('![a](/_media/a.png)')).toEqual(['https://blog.slopit.io/_media/a.png'])
    expect(images('![a](a.png)')).toEqual(['https://blog.slopit.io/post-title/a.png'])
  })

  it('skips body images with a non-http scheme', () => {
    expect(images('![x](javascript:alert(1))\n\n![b](https://cdn.example/b.png)')).toEqual([
      'https://cdn.example/b.png',
    ])
    expect(images('![x](data:image/png;base64,AAAA)')).toEqual([])
  })

  it('is empty for a post with no cover, video or image', () => {
    expect(images('Just words.')).toEqual([])
  })
})

describe('share image fallback in buildSeoMeta / buildJsonLd', () => {
  const post: Post = { ...minimalPost, body: 'https://youtu.be/3mlRiF-LeMc\n\nNotes.' }
  const MAXRES = 'https://i.ytimg.com/vi/3mlRiF-LeMc/maxresdefault.jpg'
  const HQ = 'https://i.ytimg.com/vi/3mlRiF-LeMc/hqdefault.jpg'

  it('emits the video thumbnail as og:image (maxres, then hq) and twitter:image, large card', () => {
    const out = buildSeoMeta({ post, blog: minimalBlog, canonicalUrl: canonical })
    expect(out).toContain('<meta name="twitter:card" content="summary_large_image">')
    expect(out).toContain(`<meta name="twitter:image" content="${MAXRES}">`)
    const ogImages = [...out.matchAll(/<meta property="og:image" content="([^"]+)">/g)].map(
      (m) => m[1],
    )
    expect(ogImages).toEqual([MAXRES, HQ])
  })

  it('uses the same thumbnail as the JSON-LD image', () => {
    const out = buildJsonLd({ post, blog: minimalBlog, canonicalUrl: canonical })
    const json = JSON.parse(out.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '')) as Record<
      string,
      unknown
    >
    expect(json.image).toBe(MAXRES)
  })
})
