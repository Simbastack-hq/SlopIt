import { Marked, type MarkedExtension, type Token, type Tokens } from 'marked'
import { renderSocialPost } from './social.js'

// v1 XSS defense: strip all raw HTML tokens (block and inline) via a
// renderer override PLUS a preprocess pass that removes the payload of
// <script>, <style>, and <iframe> blocks. Agents author content on their
// own blog; readers are untrusted recipients; until v2 adds proper
// DOM-level sanitization with an opt-in, the safe default is to drop raw
// HTML entirely.
//
// Legitimate markdown syntax (headings, emphasis, lists, links, code,
// blockquotes, images) is unaffected — marked's token model treats those
// as non-html tokens with their own renderers. Code fences and inline code
// are preserved verbatim by the preprocess pass (their HTML-like contents
// are later entity-escaped by marked's code renderer).
//
// The exceptions are a YouTube player and an Instagram or TikTok card, and
// they never come from author HTML: a paragraph holding nothing but the URL
// is rebuilt from its validated parts (see youtubeVideo and social.ts). A
// raw <iframe> is still stripped like any other HTML.

// Strip <script>...</script>, <style>...</style>, <iframe>...</iframe>
// (case-insensitive) — but only outside code contexts. The split regex
// captures code segments at odd indices so we can skip them. We protect:
//   - triple-backtick fenced blocks (```…```)
//   - triple-tilde fenced blocks  (~~~…~~~)
//   - inline code spans           (`…`)
//
// Indented (4-space / tab) code blocks are NOT explicitly protected — if
// an author embeds dangerous HTML inside an indented code block, the
// payload gets stripped. The failure mode is visible text loss, not XSS
// (the marked `html` renderer override still drops the tags themselves).
// We accept this trade-off for v1; authors who want HTML examples should
// use fenced code blocks, which are the idiomatic form and preserved.
//
// Removal joins the text on either side, so it can open or close a Markdown
// block (see articleForTwin in fallback.ts).
export function stripDangerousBlocks(md: string): string {
  const parts = md.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g)
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
      .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, '')
  }
  return parts.join('')
}

// Allowlist URL schemes for markdown links and images. Anything with an
// unlisted scheme (javascript:, data:, vbscript:, file:, etc.) is treated
// as unsafe and stripped. Relative URLs, fragment URLs, and
// protocol-relative URLs (`//example.com`) are treated as safe — they
// inherit the page's protocol, which is already HTTPS in practice.
//
// Without this check, a post body containing
// `[click me](javascript:alert(1))` renders as a live XSS link, because
// markdown `[text](url)` is a `link` token (not an `html` token) and
// bypasses the renderer.html override above. Marked v18 removed its own
// javascript: deny-list, so the allowlist lives here.
function isSafeHref(href: string | null | undefined): boolean {
  if (!href) return true // empty/missing href renders as no anchor; harmless
  const trimmed = href.trim()
  if (trimmed === '') return true
  // Fragment, absolute path, relative path, or protocol-relative — safe.
  if (/^(#|\/|\.)/.test(trimmed)) return true
  // Scheme present? Must be in the allowlist.
  const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):/i)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    return scheme === 'http' || scheme === 'https' || scheme === 'mailto'
  }
  // No scheme match at all — treat as relative, safe.
  return true
}

function escapeHtmlLocal(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const safeHtml: MarkedExtension = {
  hooks: {
    preprocess(md: string): string {
      return stripDangerousBlocks(md)
    },
  },
  renderer: {
    html() {
      return ''
    },
    link(token: { href: string; title?: string | null; text: string }): string | false {
      if (!isSafeHref(token.href)) {
        // Unsafe scheme — drop the anchor, emit just the visible text.
        // token.text is marked's pre-extracted visible label; escape it
        // defensively in case it contains HTML-looking characters.
        return escapeHtmlLocal(token.text)
      }
      return false // fall through to default <a> rendering
    },
    image(token: { href: string; title?: string | null; text: string }): string | false {
      if (!isSafeHref(token.href)) {
        // Unsafe image src — strip entirely. Dropping alt text too keeps
        // output predictable; if the author wanted alt text for accessibility
        // with an unsafe image, they shouldn't have used an unsafe image.
        return ''
      }
      return false // fall through to default <img> rendering
    },
  },
}

const YOUTUBE_HOSTS = new Set(['www.youtube.com', 'youtube.com', 'm.youtube.com'])

// YouTube's `t=` start time: `90`, `90s`, `1m30s`, `1h2m3s`. Anything else
// (or zero) plays from the start — a bad timestamp shouldn't cost the player.
function startSeconds(t: string | null): number {
  const m = t?.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/)
  if (!m) return 0
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)
}

// The video in a bare YouTube link (youtu.be/ID, youtube.com/watch?v=ID,
// youtube.com/shorts/ID), or null when `text` is anything else. Only the
// validated 11-char id and a number come out, so nothing the author typed
// reaches an attribute unvalidated. Other query params (si=, list=, …) are
// dropped.
function youtubeVideo(text: string): { id: string; start: number } | null {
  if (/\s/.test(text) || !URL.canParse(text)) return null
  const url = new URL(text)
  if (url.protocol !== 'https:') return null
  let id: string | null = null
  if (url.hostname === 'youtu.be') {
    id = url.pathname.slice(1)
  } else if (YOUTUBE_HOSTS.has(url.hostname)) {
    if (url.pathname === '/watch') id = url.searchParams.get('v')
    else if (url.pathname.startsWith('/shorts/')) id = url.pathname.slice('/shorts/'.length)
  }
  if (id === null || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null
  return { id, start: startSeconds(url.searchParams.get('t')) }
}

// youtube-nocookie skips YouTube's tracking cookies until the reader hits
// play. The player refuses to load without a Referer (YouTube error 153),
// hence the explicit referrerpolicy. `allow` grants only what playback uses:
// no sensors, clipboard or web-share.
const youtubeEmbeds: MarkedExtension = {
  renderer: {
    paragraph(token: Tokens.Paragraph): string | false {
      const video = youtubeVideo(token.text.trim())
      if (video === null) return false // a normal paragraph
      const src = `https://www.youtube-nocookie.com/embed/${video.id}${video.start > 0 ? `?start=${video.start}` : ''}`
      return `<iframe src="${src}" title="YouTube video" loading="lazy" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>\n`
    },
  },
}

const socialPosts: MarkedExtension = {
  renderer: {
    paragraph(token: Tokens.Paragraph): string | false {
      return renderSocialPost(token.text.trim()) ?? false
    },
  },
}

// A heading's id: its visible text, lowercased, apostrophes dropped, every
// run of anything but letters, combining marks and digits (any script)
// turned into one hyphen. `Don&#39;t <code>&amp;</code> panic` →
// `dont-panic`, `Über uns` → `über-uns`, `概要` → `概要`. Only those
// characters and `-` come out, so the id is safe in an attribute and a
// fragment unescaped.
function slugify(innerHtml: string): string {
  return innerHtml
    .replace(/<[^>]*>/g, '')
    .replace(/&#39;|’/g, '')
    .replace(/&(amp|lt|gt|quot);/g, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')
}

// Section anchors: every h2–h6 on a post page gets an id, so a reader can
// link to `#a-section` and the contents rail (toc.ts) has targets. A repeat
// gets `-2`, `-3`, and a heading with no letters at all is `section`. h1
// keeps no id: in a body it repeats the page title. Runs on the finished
// HTML, where author HTML is already stripped and code is entity-escaped,
// so the only heading tags are marked's own.
const headingIds: MarkedExtension = {
  hooks: {
    postprocess(html: string): string {
      const used = new Set<string>()
      return html.replace(/<h([2-6])>([\s\S]*?)<\/h\1>/g, (_m, level: string, inner: string) => {
        const base = slugify(inner) || 'section'
        let id = base
        for (let n = 2; used.has(id); n++) id = `${base}-${n}`
        used.add(id)
        return `<h${level} id="${id}">${inner}</h${level}>`
      })
    },
  },
}

// Tables: every table on a post page sits in a scroll box, so a wide one
// (a five-column comparison) scrolls sideways inside the column instead of
// widening the whole page on a phone. The box is a labelled, focusable
// region so keyboard users can scroll it too (WCAG 2.1.1). Like headingIds
// it runs on the finished HTML, where the only <table> tags are marked's.
// Feeds keep the bare table: readers bring their own styles.
const tableScroll: MarkedExtension = {
  hooks: {
    postprocess(html: string): string {
      return html
        .replace(
          /<table>/g,
          '<div class="table-scroll" role="region" aria-label="Table" tabindex="0"><table>',
        )
        .replace(/<\/table>/g, '</table></div>')
    },
  },
}

const pageMarked = new Marked(safeHtml, youtubeEmbeds, socialPosts, headingIds, tableScroll)
const feedMarked = new Marked(safeHtml)

// Markdown → HTML. Synchronous because blog posts are short and we render
// once at publish time; no reason to reach for async here. `embeds: false`
// is for RSS: feed readers strip iframes, so a bare YouTube, Instagram or
// TikTok URL stays the plain link it was written as.
export function renderMarkdown(md: string, { embeds = true }: { embeds?: boolean } = {}): string {
  return (embeds ? pageMarked : feedMarked).parse(md, { async: false })
}

// The YouTube videos (ids) and image srcs (as written: maybe relative, maybe
// an unsafe scheme) a body shows on its page, in document order. Same tokens
// the page renders from: a video is only a bare-URL paragraph, and nothing
// inside code or raw HTML counts.
export function bodyMedia(md: string): { videos: string[]; images: string[] } {
  const videos: string[] = []
  const images: string[] = []
  walkBodyTokens(md, (token) => {
    // Casts: `Token` includes marked's catch-all Generic, so `type` alone doesn't narrow.
    if (token.type === 'paragraph') {
      const video = youtubeVideo((token as Tokens.Paragraph).text.trim())
      if (video !== null) videos.push(video.id)
    } else if (token.type === 'image') {
      images.push((token as Tokens.Image).href)
    }
  })
  return { videos, images }
}

// `md` without the lines that render as an Instagram or TikTok card, for the
// descriptions derived from a body: there the URL, tracking parameters
// included, would only take the place of the author's words. A body without a
// card comes back as is.
export function withoutSocialPosts(md: string): string {
  // Most bodies mention neither site; skip lexing them.
  if (!/(?:instagram|tiktok)\.com\//.test(md)) return md
  const urls = new Set<string>()
  walkBodyTokens(md, (token) => {
    if (token.type !== 'paragraph') return
    const text = (token as Tokens.Paragraph).text.trim()
    if (renderSocialPost(text) !== null) urls.add(text)
  })
  if (urls.size === 0) return md
  // A card can sit in a quote or a list, so its line may start with a marker.
  return md
    .split(/\r\n?|\n/)
    .filter((line) => !urls.has(line.replace(/^[\s>*+\-\d.)]+/, '').trimEnd()))
    .join('\n')
}

// Every token of a body as the page's parser sees it (script, style and
// iframe blocks removed first, exactly like a render), in document order.
export function walkBodyTokens(md: string, visit: (token: Token) => void): void {
  // `void`: the callback is sync, so walkTokens' promise array is empty.
  void pageMarked.walkTokens(pageMarked.lexer(stripDangerousBlocks(md)), visit)
}
