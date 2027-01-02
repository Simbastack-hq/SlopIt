import { withoutSocialPosts } from './markdown.js'

/**
 * Build an auto-excerpt from markdown body: drop Instagram and TikTok cards,
 * strip common syntax, collapse whitespace, truncate to `max` (160) chars
 * with a trailing ellipsis on overflow.
 *
 * Not a real markdown parser — good enough for v1 for typical posts. Edge
 * cases (inline HTML, code fences with content) produce noisy excerpts,
 * which is acceptable; callers who care supply an explicit excerpt field.
 *
 * Lives here, not in posts.ts, because rendering also derives an excerpt
 * at render time for a post whose body uses live facts (rendering/facts.ts).
 *
 * @internal — exported for unit testing; not re-exported from src/index.ts.
 */
export function autoExcerpt(body: string, max = 160): string {
  return plainExcerpt(withoutSocialPosts(body), max)
}

/**
 * Whether `excerpt` was generated from `body`, not written by the author.
 * Excerpts stored before autoExcerpt dropped Instagram and TikTok cards still
 * have the URL in them, so that form counts too.
 */
export function isAutoExcerpt(excerpt: string | undefined, body: string): boolean {
  return excerpt === plainExcerpt(body) || excerpt === autoExcerpt(body)
}

function plainExcerpt(md: string, max = 160): string {
  const stripped = md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*#+ /gm, '')
    .replace(/^[ \t]*> /gm, '')
    .replace(/^[ \t]*[-*+] /gm, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  return clipExcerpt(stripped, max)
}

/** `text` cut to `max` chars with a trailing ellipsis, the way autoExcerpt cuts. */
export function clipExcerpt(text: string, max = 160): string {
  if (text.length <= max) return text
  return text.slice(0, max).trimEnd() + '…'
}
