import type { Blog, Post } from '../schema/index.js'
import { shownExcerpt } from './excerpt.js'
import { bodyMedia, withoutSocialPosts } from './markdown.js'
import { escapeHtml } from './templates.js'

/**
 * Strip markdown formatting, collapse whitespace, truncate on word boundary.
 * Used as the fallback for `<meta name="description">` when an author hasn't
 * set `seoDescription` or `excerpt`. Returns '' for empty / pure-formatting input.
 *
 * NOTE: input is markdown only — `renderMarkdown` strips raw HTML at publish
 * time (see `2026-04-22-create-post-design.md` decision #13), so we don't
 * need an HTML parser here.
 */
export function extractDescription(body: string, max = 160): string {
  // 0. Instagram and TikTok cards: a bare URL says nothing here.
  let s = withoutSocialPosts(body)
  // 1. Fenced code blocks (``` and ~~~), entire block.
  s = s.replace(/```[\s\S]*?```/g, ' ')
  s = s.replace(/~~~[\s\S]*?~~~/g, ' ')
  // 2. ATX headings — drop the leading hashes, keep the text.
  s = s.replace(/^#{1,6}\s+/gm, '')
  // 3. Setext underlines (=== / --- on their own line).
  s = s.replace(/^[=-]{2,}\s*$/gm, ' ')
  // 4. Blockquote markers.
  s = s.replace(/^\s*>\s?/gm, '')
  // 5. List markers (unordered + ordered).
  s = s.replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
  // 6. Images: ![alt](url) → alt
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  // 7. Links: [text](url) → text
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // 8. Emphasis + inline code markers.
  s = s.replace(/(\*\*|__|\*|_|`)/g, '')
  // 9. Collapse whitespace.
  s = s.replace(/\s+/g, ' ').trim()
  // 10. Truncate on word boundary.
  return clipDescription(s, max)
}

/** `s` cut on a word boundary to at most `max` chars, ending in `…` when cut. */
export function clipDescription(s: string, max = 160): string {
  if (s.length <= max) return s
  const head = s.slice(0, max - 1)
  const lastSpace = head.lastIndexOf(' ')
  const cut = lastSpace > 0 ? head.slice(0, lastSpace) : head
  return cut + '…'
}

/**
 * JSON.stringify with `<` replaced by the unicode escape `\u003c`, so the
 * output is safe to embed inside a `<script>` block — the literal byte
 * sequence `</script>` cannot appear. JSON.parse on the result yields the
 * original value (the escape decodes back to `<`).
 *
 * HTML-escaping (`&lt;`) would corrupt the JSON — different context.
 */
export function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

/**
 * Truthy-check that treats whitespace-only strings as absent. The schema
 * accepts `seoTitle: ''` and `seoDescription: '   '` (no `.trim().min(1)`
 * on those fields), but the renderer's contract is that "blank SEO fields
 * fall back" — so blank/whitespace-only must be treated the same as
 * undefined for resolution purposes.
 */
function nonBlank(s: string | undefined | null): string | undefined {
  if (s === undefined || s === null) return undefined
  const trimmed = s.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * The name a blog shows readers: its `title`, else its URL `name`, else
 * its id. The one definition behind the masthead, the page `<title>`,
 * `og:site_name`, JSON-LD, the RSS channel title and the llms.txt heading.
 */
export function blogDisplayName(blog: Pick<Blog, 'id' | 'name' | 'title'>): string {
  return nonBlank(blog.title) ?? nonBlank(blog.name) ?? blog.id
}

/**
 * Resolve a post's title for SEO surfaces. Returns `seoTitle` when set
 * (and non-blank), otherwise `post.title`. The schema guarantees
 * `post.title` is trim+min(1), so the result is always non-empty.
 */
export function resolveTitle(post: Post): string {
  return nonBlank(post.seoTitle) ?? post.title
}

/**
 * A post page's `<title>`, the title search engines show. `seoTitle` is
 * used exactly as written: an author who sets it is choosing the whole
 * search title, so the blog name is not appended (it may already be in
 * there). Without one it is `title — blog name`.
 */
export function resolvePageTitle(post: Post, blog: Pick<Blog, 'id' | 'name' | 'title'>): string {
  return nonBlank(post.seoTitle) ?? `${post.title} — ${blogDisplayName(blog)}`
}

/**
 * Resolve a post's description via the documented chain:
 *   post.seoDescription → post.excerpt → extractDescription(post.body)
 * Each candidate is treated as absent when blank/whitespace-only.
 * Returns '' if all three resolve to empty. Used by both buildSeoMeta
 * and buildJsonLd in this phase, and re-used by Phase 2's `.md`/RSS/
 * `llms.txt` generators. Single source of truth for description-fallback.
 */
export function resolveDescription(post: Post): string {
  return (
    nonBlank(post.seoDescription) ?? nonBlank(shownExcerpt(post)) ?? extractDescription(post.body)
  )
}

/**
 * Share images for a post (og:image, twitter:image, JSON-LD image), best
 * first; [] when it has none:
 *   cover → first YouTube embed's thumbnail → first body image
 * A video yields two URLs: maxresdefault (1280×720) is missing on some
 * videos, so hqdefault (480×360, always there) follows as a second
 * og:image. Rendering is offline, so we can't check which exists.
 * Body images are resolved against the post URL; non-http(s) ones skipped.
 */
export function resolveShareImages(post: Post, canonicalUrl: string): string[] {
  if (post.coverImage) return [post.coverImage]
  const { videos, images } = bodyMedia(post.body)
  if (videos.length > 0) {
    return [
      `https://i.ytimg.com/vi/${videos[0]}/maxresdefault.jpg`,
      `https://i.ytimg.com/vi/${videos[0]}/hqdefault.jpg`,
    ]
  }
  for (const src of images) {
    if (!URL.canParse(src, canonicalUrl)) continue
    const url = new URL(src, canonicalUrl)
    if (url.protocol === 'http:' || url.protocol === 'https:') return [url.href]
  }
  return []
}

/**
 * Strip one trailing slash from a base URL so that callers can safely
 * append `'/' + slug + '/'` without producing double slashes.
 *
 * Platform passes named-blog base URLs as `https://${name}.slopit.io/`
 * (with trailing slash); the existing inline concatenation in
 * `generator.ts` would produce `https://${name}.slopit.io//slug/`.
 * This helper normalizes once at the boundary.
 */
export function normalizeBaseUrl(s: string): string {
  return s.endsWith('/') ? s.slice(0, -1) : s
}

/**
 * Effective language of a post: its own override, else the blog default.
 * Stored values are canonical and non-blank (schema boundary), so no
 * blank-handling is needed. Single source of truth for `<html lang>`,
 * dates, `og:locale`, JSON-LD `inLanguage`, and `.md` frontmatter.
 */
export function resolveLanguage(
  post: Pick<Post, 'language'>,
  blog: Pick<Blog, 'language'>,
): string {
  return post.language ?? blog.language
}

// Scripts written right-to-left. Direction is decided by the *script*
// the tag maximises to (CLDR likely-subtags), not the language: `ar-Latn`
// is ltr, `az-Arab` is rtl. `Intl.Locale#getTextInfo()` would be the
// direct answer but does not exist on Node 20, which production runs.
const RTL_SCRIPTS = new Set(['Arab', 'Hebr', 'Thaa', 'Syrc', 'Nkoo', 'Adlm'])

/** `dir` attribute value for a language tag. */
export function textDirection(tag: string): 'ltr' | 'rtl' {
  const script = new Intl.Locale(tag).maximize().script
  return script !== undefined && RTL_SCRIPTS.has(script) ? 'rtl' : 'ltr'
}

/**
 * Open Graph `og:locale` value: `language_TERRITORY` per the OG spec.
 * A bare `ru` maximises to `ru-Cyrl-RU` → `ru_RU`; `zh-Hant-TW` → `zh_TW`.
 * No hand-written territory table, no hyphen→underscore guesswork.
 */
export function ogLocale(tag: string): string {
  const m = new Intl.Locale(tag).maximize()
  return m.region !== undefined ? `${m.language}_${m.region}` : m.language
}

export interface SeoInput {
  post: Post
  blog: Blog
  canonicalUrl: string
  /**
   * Languages of this post's published translations (not including its
   * own). Each becomes an `og:locale:alternate`. Omit or pass [] for a
   * post with no translations.
   */
  alternateLanguages?: readonly string[]
}

/**
 * Build a `<script type="application/ld+json">` block for the post.
 * Required keys: @context, @type, headline, datePublished, mainEntityOfPage.
 * Optional keys (emitted only when source data is present):
 *   dateModified, author, image, description, keywords.
 *
 * Uses escapeJsonForScript to neutralize </script> injection from any
 * user-controlled string (title, author, tags, etc.).
 */
export function buildJsonLd(input: SeoInput): string {
  const { post, blog, canonicalUrl } = input
  // Description follows the documented fallback chain via resolveDescription.
  // Phase 2 reuses the same helper so .md/RSS/llms.txt produce the same
  // description for the same post.
  const description = resolveDescription(post)

  const data: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: resolveTitle(post),
    datePublished: post.publishedAt ?? post.createdAt,
    mainEntityOfPage: canonicalUrl,
    inLanguage: resolveLanguage(post, blog),
    isPartOf: { '@type': 'Blog', name: blogDisplayName(blog) },
  }

  if (post.updatedAt && post.publishedAt && post.updatedAt !== post.publishedAt) {
    data.dateModified = post.updatedAt
  }
  const author = nonBlank(post.author)
  if (author) {
    data.author = { '@type': 'Person', name: author }
  }
  const [image] = resolveShareImages(post, canonicalUrl)
  if (image) {
    data.image = image
  }
  if (description) {
    data.description = description
  }
  if (post.tags && post.tags.length > 0) {
    data.keywords = post.tags.join(',')
  }

  return `<script type="application/ld+json">${escapeJsonForScript(data)}</script>`
}

/**
 * Build the full block of SEO `<meta>` tags for a post. Always emits
 * og:title, og:type, og:url, og:site_name, twitter:card. Conditional
 * emit for description (when derivable), image, author, tags, and
 * article:modified_time.
 *
 * Output is `\n`-joined for readable view-source. All user-controlled
 * values pass through escapeHtml.
 */
export function buildSeoMeta(input: SeoInput): string {
  const { post, blog, canonicalUrl } = input
  const lines: string[] = []

  const title = resolveTitle(post)
  const description = resolveDescription(post)
  const author = nonBlank(post.author)
  const siteName = blogDisplayName(blog)
  const images = resolveShareImages(post, canonicalUrl)
  const hasModified = Boolean(
    post.updatedAt && post.publishedAt && post.updatedAt !== post.publishedAt,
  )

  // Description (only when we have one)
  if (description) {
    lines.push(`<meta name="description" content="${escapeHtml(description)}">`)
  }
  if (author) {
    lines.push(`<meta name="author" content="${escapeHtml(author)}">`)
  }

  // Open Graph
  lines.push(`<meta property="og:title" content="${escapeHtml(title)}">`)
  if (description) {
    lines.push(`<meta property="og:description" content="${escapeHtml(description)}">`)
  }
  lines.push(`<meta property="og:type" content="article">`)
  lines.push(`<meta property="og:url" content="${escapeHtml(canonicalUrl)}">`)
  lines.push(`<meta property="og:site_name" content="${escapeHtml(siteName)}">`)
  lines.push(
    `<meta property="og:locale" content="${escapeHtml(ogLocale(resolveLanguage(post, blog)))}">`,
  )
  for (const alt of input.alternateLanguages ?? []) {
    lines.push(`<meta property="og:locale:alternate" content="${escapeHtml(ogLocale(alt))}">`)
  }
  for (const image of images) {
    lines.push(`<meta property="og:image" content="${escapeHtml(image)}">`)
    lines.push(`<meta property="og:image:alt" content="${escapeHtml(title)}">`)
  }

  // Article namespace
  if (post.publishedAt) {
    lines.push(`<meta property="article:published_time" content="${escapeHtml(post.publishedAt)}">`)
  }
  if (hasModified && post.updatedAt) {
    lines.push(`<meta property="article:modified_time" content="${escapeHtml(post.updatedAt)}">`)
  }
  if (author) {
    lines.push(`<meta property="article:author" content="${escapeHtml(author)}">`)
  }
  if (post.tags) {
    for (const tag of post.tags) {
      lines.push(`<meta property="article:tag" content="${escapeHtml(tag)}">`)
    }
  }

  // Twitter Card
  lines.push(
    `<meta name="twitter:card" content="${images.length > 0 ? 'summary_large_image' : 'summary'}">`,
  )
  lines.push(`<meta name="twitter:title" content="${escapeHtml(title)}">`)
  if (description) {
    lines.push(`<meta name="twitter:description" content="${escapeHtml(description)}">`)
  }
  if (images.length > 0) {
    lines.push(`<meta name="twitter:image" content="${escapeHtml(images[0])}">`)
  }

  return lines.join('\n')
}
