import { describe, expect, it } from 'vitest'
import { BlogAnalyticsSchema, BlogPatchSchema, BlogSchema, PostPatchSchema } from '../src/index.js'

describe('PostPatchSchema', () => {
  it('rejects invalid status values', () => {
    const result = PostPatchSchema.safeParse({ status: 'scheduled' })
    expect(result.success).toBe(false)
  })

  it('trims title whitespace', () => {
    const parsed = PostPatchSchema.parse({ title: '  hello  ' })
    expect(parsed.title).toBe('hello')
  })

  it('accepts an http(s) coverImage but rejects an empty one or a dangerous scheme', () => {
    expect(PostPatchSchema.parse({ coverImage: 'https://cdn.example/c.png' }).coverImage).toBe(
      'https://cdn.example/c.png',
    )
    expect(() => PostPatchSchema.parse({ coverImage: '' })).toThrow()
    expect(() => PostPatchSchema.parse({ coverImage: 'javascript:alert(1)' })).toThrow()
  })
})

describe('BlogAnalyticsSchema', () => {
  it('accepts a Google Analytics config with G- prefix measurement id', () => {
    const parsed = BlogAnalyticsSchema.parse({ googleAnalytics: { measurementId: 'G-ABC123XYZ' } })
    expect(parsed?.googleAnalytics?.measurementId).toBe('G-ABC123XYZ')
  })

  it('rejects unknown provider keys (strict)', () => {
    expect(() => BlogAnalyticsSchema.parse({ fathom: { siteId: 'y' } })).toThrow()
  })

  it('rejects malformed measurement id', () => {
    expect(() =>
      BlogAnalyticsSchema.parse({ googleAnalytics: { measurementId: 'UA-123' } }),
    ).toThrow()
  })

  // The legacy `scriptUrl` field was an arbitrary-script injection vector
  // (a caller pointed it at an attacker-controlled file). It is removed;
  // the strict provider objects must now reject it as an unknown key so a
  // stale client or a hand-edited payload can't smuggle a script URL back in.
  it('rejects the legacy scriptUrl field (strict)', () => {
    expect(() =>
      BlogAnalyticsSchema.parse({
        umami: { scriptUrl: 'https://evil.example/x.js', siteId: 'x' },
      }),
    ).toThrow()
    expect(() =>
      BlogAnalyticsSchema.parse({
        plausible: { scriptUrl: 'https://evil.example/x.js', domain: 'd' },
      }),
    ).toThrow()
  })
})

// Everything a stored blog has besides the two settings under test.
const storedBlog = {
  id: 'b1',
  name: null,
  title: null,
  theme: 'minimal',
  createdAt: '2026-01-01T00:00:00Z',
  language: 'en',
  accentColor: null,
  logoUrl: null,
  faviconUrl: null,
}

// The two schemas declare these fields separately, so both are checked.
describe.each([
  { name: 'BlogSchema', schema: BlogSchema, base: storedBlog },
  { name: 'BlogPatchSchema', schema: BlogPatchSchema, base: {} },
])('$name settings', ({ schema, base }) => {
  it.each([
    { parentSiteUrl: null },
    { parentSiteUrl: 'http://example.com' },
    {
      parentSiteUrl: 'https://example.com',
      analytics: {
        umami: { siteId: 'site-1' },
        plausible: { domain: 'blog.example.com' },
        googleAnalytics: { measurementId: 'G-ABC123' },
      },
    },
  ])('keeps %j', (settings) => {
    const blog = { ...base, ...settings }
    expect(schema.parse(blog)).toEqual(blog)
  })

  // parentSiteUrl is rendered into an `<a href>`. A `javascript:` (or
  // data:/vbscript:) scheme would become a live stored-XSS link — the
  // schema must reject every non-http(s) scheme, not just non-URLs.
  it.each([
    'not-a-url',
    'javascript:alert(document.cookie)',
    'JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
  ])('rejects parentSiteUrl %s', (parentSiteUrl) => {
    expect(schema.safeParse({ ...base, parentSiteUrl }).success).toBe(false)
  })
})

describe('BlogPatchSchema', () => {
  it('an empty patch gets no defaults (it must stay a no-op)', () => {
    expect(BlogPatchSchema.parse({})).toEqual({})
  })
})
