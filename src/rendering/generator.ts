import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { getBlogInternal } from '../blogs.js'
import type { Store } from '../db/store.js'
import { loadBlogFacts } from '../facts.js'
import { renderedArticleRevision } from '../interactive/drafts.js'
import { loadHostedImages } from '../media.js'
import { listBlogLanguages, listPublishedPostsForBlog } from '../posts.js'
import type { Blog, Post } from '../schema/index.js'
import {
  buildLlmsTxt,
  buildRobotsTxt,
  buildRssFeed,
  buildSitemap,
  ROBOTS_TXT_HEADER,
} from './feeds.js'
import { shownExcerpt } from './excerpt.js'
import { instant, materializePost, type FactRecord, type MaterializedPost } from './facts.js'
import { brandCss, brandFavicon, renderFaviconLink, renderMastheadName } from './brand.js'
import { articleForTwin, renderFallback, type TrustedAttachment } from './fallback.js'
import { buildFrontmatter } from './frontmatter.js'
import {
  addBodyPictures,
  coverSizes,
  findHosted,
  renderPicture,
  thumbSizes,
  type HostedImages,
} from './picture.js'
import {
  blogDisplayName,
  buildJsonLd,
  buildSeoMeta,
  normalizeBaseUrl,
  resolveDescription,
  resolveLanguage,
  resolvePageTitle,
  resolveShareImages,
  textDirection,
} from './seo.js'
import { renderSocialScript } from './social.js'
import { escapeHtml, isHttpUrl, loadTheme, render, type ThemeAssets } from './templates.js'
import { languageLabel, stringsFor } from './strings.js'
import { renderToc } from './toc.js'

export interface RendererConfig {
  store: Store
  outputDir: string
  baseUrl: string
  /**
   * Optional post-processor that receives fully-rendered HTML and
   * returns transformed HTML before it's written to disk. Called for
   * every HTML write: `renderPost` (one post page), `renderBlogPosts`
   * (every post page), and `renderBlog` (every home page). NOT called
   * for non-HTML outputs (.md, llms.txt, feed.xml, sitemap.xml, robots.txt).
   *
   * `blogId` is passed so the caller can look up per-blog config like
   * `blog.analytics` without re-resolving it. Identity is the default.
   *
   * Platform uses this to inject analytics `<script>` tags into <head>
   * (Phase 3c). Self-hosted callers pass nothing and get unchanged behavior.
   *
   * Must be repeatable: for the same `(html, blogId)` and the same blog
   * state it reads, it returns the same output. The same page is
   * re-rendered many times over its life (every sibling publish, every
   * blog patch, ops re-render scripts), and each run replaces the file.
   */
  postprocessHtml?: (html: string, blogId: string) => string
  /**
   * Whether search engines may index this blog. Default: yes. When it
   * returns false, every HTML page core writes for the blog carries
   * `<meta name="robots" content="noindex">` (added before
   * `postprocessHtml` runs), `sitemap.xml` is an empty `<urlset>` and
   * `robots.txt` has no `Sitemap:` line. robots.txt still allows
   * everything, so crawlers can fetch the pages and see the noindex.
   * Feeds, `.md` and `llms.txt` are unchanged.
   *
   * Read at render time: a host flips a blog by re-rendering it (home,
   * manifests, every post page). Platform uses it to keep new or abusive
   * free blogs out of search; self-hosted callers pass nothing.
   */
  indexable?: (blogId: string) => boolean
  /**
   * The interactive attachment approved for a public post, or null.
   * Default: none, and every output is unchanged. When there is one, its
   * static view (see fallback.ts) follows the body on the post page and in
   * `<slug>.md`, and the post's feed items get a one-line summary. Nothing
   * is ever run, and the program text is in no output.
   *
   * Core does not approve anything. The host must return an attachment
   * only while its owner's approval covers this exact post (its text
   * included) and is not withdrawn: compare the approved revision with
   * `renderedArticleRevision(store, post)`. Core can't check that, and an
   * edit re-renders the post at once, so a host that ignores the text would
   * put old examples under a new article. Core does ignore the answer when
   * `post` is not the post as stored now: that output is written without
   * the attachment.
   *
   * With this set, renders of one blog may overlap, in one process or
   * several, and the files still end up as the last approval and edit left
   * them (see renderFiles). Every process that renders the blog must set it.
   * `renderPost` and `renderPostMarkdown` then use the live post stored at
   * the slug, not the caller's copy, and write no post file when a published
   * copy's post is no longer live.
   *
   * Read at render time, at least once per output: give the same answer
   * until the approval changes, then re-render the post. Never asked about
   * drafts (scheduled posts included), posts in a translation group, or
   * posts showing live facts, whose text changes without an edit. Those stay
   * plain. An invalid attachment or version id fails the render, and so
   * does a body whose unclosed blocks leave no safe place for the view in
   * `<slug>.md` (see articleForTwin).
   */
  trustedAttachment?: (post: Post) => TrustedAttachment | null
}

export interface Renderer {
  readonly baseUrl: string
  /**
   * True when posts may carry an attachment (`trustedAttachment` is set).
   * Joining a translation group takes a post's attachment away, so the
   * post writes then re-render an adopted target even when the post that
   * adopts it stays a draft. Absent or false: that write touches no file.
   * A renderer that wraps this one must pass it on, with `showsAttachment`.
   */
  readonly rendersAttachments?: boolean
  /**
   * Whether `post`, as stored now, has an approved attachment that this
   * renderer would show. The post writes ask inside their transaction and
   * refuse an edit or adoption that would take the attachment away.
   * Required when `rendersAttachments` is true.
   */
  readonly showsAttachment?: (post: Post) => boolean
  renderPost(blogId: string, post: Post): void
  /**
   * Write the blog's home page(s): `index.html` for the root language
   * and `lang/<tag>/index.html` for every other language the blog
   * publishes in (see `listBlogLanguages`). Does not remove homes of
   * languages that no longer have posts — that is `pruneLanguageHomes`,
   * which mutation primitives call last because it is destructive.
   */
  renderBlog(blogId: string): void
  /**
   * Re-write `<slug>/index.html` for every published post in the blog.
   * Post pages embed blog-wide state (the "More from this blog" list of
   * the newest posts, and the hreflang links + language switcher of a
   * translation group), so they are blog-level derived output like the
   * home pages: any change to the published set, or to a post's title,
   * description, language or group, must be followed by this call. HTML
   * only — `.md` and the manifests do not depend on sibling posts. The
   * exception is a renderer with `trustedAttachment`: a sibling joining a
   * post's group (or failing to) changes whether that post shows its
   * attachment, so its `.md` is re-written with its page.
   */
  renderBlogPosts(blogId: string): void
  /**
   * Remove `lang/<tag>/` for every language that no longer has a
   * published post (and `lang/` itself once empty). ENOENT-tolerant.
   * Destructive, so every mutation primitive calls it LAST, after every
   * render in the sequence has succeeded — a render failure then leaves
   * the old home on disk for the compensated DB state, never a hole.
   * `createPost` needs it too: publishing can change which language is
   * the root (see `listBlogLanguages`), which moves a home from
   * `lang/<tag>/` to `/`.
   */
  pruneLanguageHomes(blogId: string): void
}

/**
 * Renderer contract for the mutation primitives (updatePost, deletePost).
 * Extends Renderer with the file-cleanup hook they require to preserve
 * the spec's success invariant (rendered files match post-call state).
 * Shipped `createRenderer` returns MutationRenderer. Consumers who
 * implement a custom Renderer (e.g., object-storage instead of disk)
 * must extend it to MutationRenderer before passing to update/delete.
 */
export interface MutationRenderer extends Renderer {
  /**
   * Remove the post directory for (blogId, slug). ENOENT-tolerant —
   * a missing directory is the desired end state and should not throw.
   * Hard I/O failures (EACCES, EIO) SHOULD throw so callers can apply
   * compensation. A post from before the slug `lang` was reserved owns only
   * `lang/index.html`: the language homes and feeds beside it must stay.
   */
  removePostFiles(blogId: string, slug: string): void
  /**
   * Absolute path to the blog's media directory
   * (`<outputDir>/<blogId>/_media`). Pure path computation — does not
   * create the directory. Callers `mkdirSync(dir, { recursive: true })`
   * on first write.
   */
  mediaDir(blogId: string): string
  /**
   * Write the per-post `<slug>.md` source file (YAML frontmatter + the
   * body, live facts substituted) alongside the existing
   * `<slug>/index.html`. Atomic via `writeFileAtomic`. Called from
   * `renderPost` for published posts. Pass the stored post: the renderer
   * substitutes facts itself.
   */
  renderPostMarkdown(blogId: string, post: Post): void
  /**
   * Remove the per-post `<slug>.md` source file. ENOENT-tolerant.
   * Called from the published→draft branch of `updatePost` and from
   * `deletePost`.
   */
  deletePostMarkdown(blogId: string, slug: string): void
  /**
   * (Re)emit the per-blog manifest files together — `llms.txt`,
   * `sitemap.xml`, `robots.txt`, `feed.xml` and one `lang/<tag>/feed.xml`
   * per other language. They share the same per-blog published-posts query so one
   * method is cheaper than several. Atomic per file. Called whenever any
   * post in the blog changes lifecycle (publish, update, unpublish, delete).
   */
  renderManifests(blogId: string): void
}

/**
 * Format an ISO timestamp for human display in `locale` (a canonical
 * BCP-47 tag — the page's language). Returns '' on null/undefined.
 *
 * Pinned to UTC so static output is deterministic regardless of host
 * timezone — '2025-01-01T00:00:00Z' renders as 'January 1, 2025'
 * everywhere, not 'December 31, 2024' on LAX deploys.
 *
 * @internal
 */
export function formatDate(iso: string | null | undefined, locale: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  return d.toLocaleDateString(locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

/**
 * URL path segment of a language's home directory: the lowercase
 * canonical tag (`pt-BR` → `pt-br`). URL paths are case-sensitive on
 * disk and lowercase is the convention; `hreflang` values keep the
 * canonical case.
 *
 * @internal
 */
export function languageSegment(tag: string): string {
  return tag.toLowerCase()
}

/**
 * Absolute URL of a language's home page: the blog root for the root
 * language, `<root>lang/<tag>/` for every other. The one place that
 * spells this out — canonicals, hreflang, feeds, the sitemap and the
 * switcher all go through it.
 *
 * @internal
 */
export function homeUrl(root: string, lang: string, rootLang: string): string {
  return lang === rootLang ? root : root + 'lang/' + languageSegment(lang) + '/'
}

/**
 * Static fragment injected into `{{{postList}}}` when a blog has no
 * published posts yet. A dead-empty index (masthead + footer and
 * nothing in between) reads as broken; this gives the blank page a
 * voice — a typed "waiting for the first post" line with a blinking
 * caret, plus a nudge for the owner. Deliberately contains zero
 * user-derived fields, so the raw injection stays safe without
 * escaping. Styles live in each theme's style.css under `.empty-state`.
 */
const EMPTY_STATE_HTML =
  '<section class="empty-state">' +
  '<p class="empty-type-line" aria-hidden="true"><span class="empty-type">waiting for the first post</span></p>' +
  '<h2>Nothing here yet.</h2>' +
  '<p class="empty-sub">The blog is ready. The slop is not.</p>' +
  '<p class="empty-owner"><strong>Your blog?</strong> Your AI has the key. Ask it to publish. The first post takes about a minute.</p>' +
  '</section>'

/**
 * Build the home-page post list fragment. Every user-derived field is
 * HTML-escaped at the boundary here so the `{{{postList}}}` raw injection
 * stays safe. `root` is the blog's absolute root URL, which relative body
 * images resolve against. `hrefPrefix` is `''` on the root home and
 * `'../../'` on a `lang/<tag>/` home, so post links resolve from either
 * depth.
 *
 * A post gets a thumbnail beside its text when its share image (cover →
 * video thumbnail → first body image) is one of the blog's own uploads
 * with smaller copies (`images`). Any other image would load in full to
 * fill a small box, so that row is text only. The thumbnail is decorative
 * (`alt=""`): the title beside it is the link and says the same thing. The
 * first three rows are in view on load, so only later ones load lazily.
 *
 * @internal
 */
export function renderPostList(
  posts: Post[],
  locale: string,
  root: string,
  hrefPrefix = '',
  images: HostedImages = new Map(),
): string {
  if (posts.length === 0) return EMPTY_STATE_HTML
  return posts
    .map((p, i) => {
      const text = shownExcerpt(p)
      const excerpt = text ? `<p>${escapeHtml(text)}</p>` : ''
      const [image] = resolveShareImages(p, root + p.slug + '/')
      const hosted = image ? findHosted(images, image, root) : undefined
      const thumb = hosted
        ? renderPicture(
            `<img class="post-item-thumb" src="${escapeHtml(image)}" alt=""${i < 3 ? '' : ' loading="lazy"'} decoding="async">`,
            hosted,
            thumbSizes(hosted),
          )
        : ''
      return (
        `<article class="post-item">` +
        `<div class="post-item-text">` +
        `<time datetime="${escapeHtml(p.publishedAt ?? '')}">${escapeHtml(formatDate(p.publishedAt, locale))}</time>` +
        `<h2><a href="${escapeHtml(hrefPrefix + p.slug)}/">${escapeHtml(p.title)}</a></h2>` +
        excerpt +
        `</div>` +
        thumb +
        `</article>`
      )
    })
    .join('')
}

/**
 * Build the cover-image fragment. Empty string when no coverImage.
 * URL is escaped because it lands inside an HTML attribute. The cover is
 * the first image a reader sees, so it loads ahead of the others; one of
 * the blog's own uploads (`images`) also comes at the size the page needs.
 *
 * @internal
 */
export function renderCoverImage(
  coverImage: string | undefined,
  alt: string,
  images: HostedImages = new Map(),
): string {
  if (!coverImage) return ''
  const hosted = findHosted(images, coverImage, coverImage)
  const size = hosted ? ` width="${hosted.width}" height="${hosted.height}"` : ''
  const img = `<img class="cover" src="${escapeHtml(coverImage)}" alt="${escapeHtml(alt)}"${size} fetchpriority="high">`
  return hosted ? renderPicture(img, hosted, coverSizes) : img
}

/**
 * Build the tag-pill fragment. Empty string when no tags.
 *
 * @internal
 */
export function renderTagList(tags: string[]): string {
  if (tags.length === 0) return ''
  return (
    `<div class="tags">` + tags.map((t) => `<span>#${escapeHtml(t)}</span>`).join('') + `</div>`
  )
}

/**
 * Build the "More from this blog" fragment for a post page: the three
 * newest published posts in the same language, excluding the post being
 * rendered. Returns '' when there is nothing else to link to, so a
 * one-post blog (or a one-post language) renders no heading.
 *
 * `published` is the newest-first published list the caller has already
 * filtered to the post's language. Every user-derived field is
 * HTML-escaped here so the `{{{moreFrom}}}` raw injection stays safe.
 *
 * Markup deliberately avoids `<article>` and the `post-item` class. Those
 * are the two markers a consumer's `postprocessHtml` hook can rely on to
 * tell a post page (exactly one `</article>`, no `post-item` article)
 * from a home page, and this block must not blur them.
 *
 * @internal
 */
export function renderMoreFrom(self: Post, published: Post[], heading: string): string {
  const others = published.filter((p) => p.id !== self.id).slice(0, 3)
  if (others.length === 0) return ''
  const items = others
    .map((p) => {
      const description = resolveDescription(p)
      const blurb = description ? `<p>${escapeHtml(description)}</p>` : ''
      return `<li><a href="../${escapeHtml(p.slug)}/">${escapeHtml(p.title)}</a>${blurb}</li>`
    })
    .join('')
  return (
    `<nav class="more-from" aria-labelledby="more-from-heading">` +
    `<h2 id="more-from-heading">${escapeHtml(heading)}</h2>` +
    `<ul>${items}</ul>` +
    `</nav>`
  )
}

export interface AlternateEntry {
  /** Canonical BCP-47 tag of this variant. */
  language: string
  /** Absolute URL of this variant. */
  url: string
}

/**
 * `<link rel="alternate" hreflang>` lines for a page that exists in
 * several languages (a translation group's posts, or the home pages).
 * Includes the page itself, as hreflang requires; `x-default` points at
 * the `rootLang` variant when the set has one. Returns '' for fewer than
 * two entries, so a page with no translations emits nothing.
 *
 * @internal
 */
export function renderAlternates(entries: readonly AlternateEntry[], rootLang: string): string {
  if (entries.length < 2) return ''
  const lines = entries.map(
    (e) =>
      `<link rel="alternate" hreflang="${escapeHtml(e.language)}" href="${escapeHtml(e.url)}">`,
  )
  const root = entries.find((e) => e.language === rootLang)
  if (root) {
    lines.push(`<link rel="alternate" hreflang="x-default" href="${escapeHtml(root.url)}">`)
  }
  return lines.join('\n')
}

export interface LanguageNavEntry {
  /** Canonical BCP-47 tag. */
  language: string
  /** href of this language's page, relative to the page being rendered. */
  href: string
}

/**
 * From this many languages on, a page switches language through the
 * masthead menu (renderLanguageMenu) instead of the inline row
 * (renderLanguageNav). Two or three names sit on one line under a title;
 * eight wrap onto two lines of links above the cover on a phone, and any
 * one reader needs at most one of them.
 *
 * @internal
 */
export const LANGUAGE_MENU_MIN = 4

/**
 * The language switcher: one item per language, each named in its own
 * language (`Deutsch · English · Français`), the current one a plain
 * `<span aria-current="page">`. `dir="auto"` isolates an Arabic or
 * Hebrew name inside an LTR row and vice versa. Returns '' for fewer
 * than two entries, and from LANGUAGE_MENU_MIN on, where the masthead
 * menu takes over. Every label, attribute and href is escaped here so
 * the `{{{…}}}` raw injection stays safe.
 *
 * @internal
 */
export function renderLanguageNav(
  entries: readonly LanguageNavEntry[],
  current: string,
  label: string,
): string {
  if (entries.length < 2 || entries.length >= LANGUAGE_MENU_MIN) return ''
  const items = entries
    .map((e) => {
      const name = escapeHtml(languageLabel(e.language))
      const lang = escapeHtml(e.language)
      return e.language === current
        ? `<span aria-current="page" lang="${lang}" dir="auto">${name}</span>`
        : `<a lang="${lang}" hreflang="${lang}" dir="auto" href="${escapeHtml(e.href)}">${name}</a>`
    })
    .join('')
  return `<nav class="translations" aria-label="${escapeHtml(label)}">${items}</nav>`
}

// Feather's "globe" (MIT), drawn in the text color.
const GLOBE =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>'

// The menu is a <details>, so it opens and closes without this. The
// script only closes it the way a menu is expected to close: Escape
// (focus back on the button), a click outside, or tabbing past it. A
// block, not top-level consts, so it can't collide with the contents
// rail's script on the same page.
const LANGUAGE_MENU_SCRIPT = `<script>
{
  const menu = document.currentScript.previousElementSibling
  addEventListener('click', (e) => {
    if (menu.open && !menu.contains(e.target)) menu.open = false
  })
  addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !menu.open) return
    const inside = menu.contains(document.activeElement)
    menu.open = false
    if (inside) menu.querySelector('summary').focus()
  })
  menu.addEventListener('focusout', (e) => {
    if (e.relatedTarget && !menu.contains(e.relatedTarget)) menu.open = false
  })
}
</script>`

/**
 * The masthead language menu, for a page in LANGUAGE_MENU_MIN or more
 * languages: a globe and the current language's code (`EN`) that opens
 * a list of every language, each named in its own language and linked,
 * the current one marked `aria-current="page"`. The code is the primary
 * subtag unless two entries share it (`pt-BR` and `pt-PT` → `PT-BR`),
 * then at most two subtags so the button stays small
 * (`en-Latn-US-oxendict` → `EN-LATN`); the list names it in full.
 * The button's accessible name is the visible code and then the
 * current language's name ("EN English"), so speech control can target
 * what is on screen (WCAG 2.5.3) and a screen reader still hears the
 * language. Returns '' below LANGUAGE_MENU_MIN, where the inline
 * row is used. Escaped here like renderLanguageNav.
 *
 * @internal
 */
export function renderLanguageMenu(
  entries: readonly LanguageNavEntry[],
  current: string,
  label: string,
): string {
  if (entries.length < LANGUAGE_MENU_MIN) return ''
  const primary = (tag: string) => tag.split('-')[0]
  const shared = entries.filter((e) => primary(e.language) === primary(current)).length > 1
  const code = (shared ? current.split('-').slice(0, 2).join('-') : primary(current)).toUpperCase()
  const items = entries
    .map((e) => {
      const lang = escapeHtml(e.language)
      const here = e.language === current ? ' aria-current="page"' : ''
      return `<li><a lang="${lang}" hreflang="${lang}" href="${escapeHtml(e.href)}"${here}><span dir="auto">${escapeHtml(languageLabel(e.language))}</span></a></li>`
    })
    .join('')
  return (
    `<nav class="lang-menu" aria-label="${escapeHtml(label)}"><details><summary>` +
    `${GLOBE}<span class="lang-menu-code">${escapeHtml(code)}</span>` +
    `<span class="visually-hidden" lang="${escapeHtml(current)}"> ${escapeHtml(languageLabel(current))}</span>` +
    `</summary><ul>${items}</ul></details>${LANGUAGE_MENU_SCRIPT}</nav>`
  )
}

/**
 * Core's single branding hook. Documented exception to ARCHITECTURE.md
 * rule #5. Platform may strip/replace based on plan.
 *
 * @internal
 */
export function renderPoweredBy(): string {
  return `<a href="https://slopit.io">Powered by SlopIt</a>`
}

/**
 * Build the optional "back to parent site" link. Empty string when
 * `parentSiteUrl` is null/undefined — the templates inline the result
 * via `{{{parentSiteLink}}}` inside the masthead row, so absent config
 * renders no markup at all. The visible label is a fixed "Main site →"
 * rather than the parent hostname: most blogs sit under the same brand
 * as their parent (blog.acme.com → acme.com), so echoing the hostname
 * would duplicate the blog's masthead name beside it. A generic label
 * reads cleanly in that common case and is no less clear when parent
 * and blog are unrelated. The href is escaped because it lands inside
 * an HTML attribute.
 *
 * @internal
 */
export function renderParentSiteLink(
  parentSiteUrl: string | null | undefined,
  label: string,
  dir: 'ltr' | 'rtl',
): string {
  if (!parentSiteUrl) return ''
  // Defense in depth: the schema (`httpUrl`) rejects non-http(s) schemes
  // at the write boundary, but a row written before that constraint — or
  // a corrupt write — must not render as a live `javascript:` link. Drop
  // anything that isn't http(s) rather than emit an XSS anchor.
  if (!isHttpUrl(parentSiteUrl)) return ''
  // The arrow points "outward" in the page's reading direction.
  const arrow = dir === 'rtl' ? '&larr;' : '&rarr;'
  return `<a class="parent-site" href="${escapeHtml(parentSiteUrl)}">${escapeHtml(label)} ${arrow}</a>`
}

/**
 * Write `content` to `path` atomically: write to `${path}.<pid>.tmp` first,
 * then rename. POSIX rename is atomic, so a concurrent reader (Caddy)
 * never sees a partially-written file.
 *
 * Used by all renderer write paths: per-post `<slug>/index.html` and
 * `<slug>.md`, plus per-blog `index.html`, `llms.txt`, `feed.xml`,
 * `sitemap.xml`, `robots.txt` and the `lang/<tag>/` copies of the first
 * and third.
 *
 * Creates the parent directory if it doesn't exist.
 *
 * @internal
 */
function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  // Per-process temp name: a consumer's ops script can render beside its
  // live server, and a shared `.tmp` lets one process rename the other's
  // file away mid-write (ENOENT, which rolls back a live publish).
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, path)
}

/** How a render puts out a file: at once, or held back (see renderFiles). */
type WriteFile = typeof writeFileAtomic

/**
 * Counts the finished renders and file removals of each blog, across every
 * process on the database. Made here and not in a migration, so that a host
 * without attachments gets no table.
 */
function renderCounter({ db }: Store) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS interactive_renders (
       blog_id  TEXT PRIMARY KEY REFERENCES blogs(id) ON DELETE CASCADE,
       finished INTEGER NOT NULL
     )`,
  )
  const read = db.prepare('SELECT finished FROM interactive_renders WHERE blog_id = ?').pluck()
  const add = db.prepare(
    `INSERT INTO interactive_renders (blog_id, finished) VALUES (?, 1)
     ON CONFLICT (blog_id) DO UPDATE SET finished = finished + 1`,
  )
  return {
    read: (blogId: string) => read.get(blogId) as number | undefined,
    add: (blogId: string) => add.run(blogId),
  }
}

/**
 * Whether the renderer may (re)write the robots.txt at `path`: it is
 * missing, or it starts with ROBOTS_TXT_HEADER. Anything else is the
 * operator's crawl policy. That includes a file we can't read: the
 * renderer always writes files it can read back, so an unreadable one
 * was put there by someone else.
 *
 * @internal
 */
function isRendererRobotsTxt(path: string): boolean {
  try {
    return readFileSync(path, 'utf8').startsWith(ROBOTS_TXT_HEADER)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return true
    if (code === 'EACCES' || code === 'EPERM') return false
    throw e
  }
}

/**
 * Write the theme's per-blog static assets (style.css, favicon.svg) into
 * a blog's output directory, in the blog's accent color when it has one
 * (see brand.ts). Always overwrites (not copy-if-missing) so blogs pick
 * up theme changes on the next publish after a package upgrade, and a
 * brand change on the next render. Creates the blog dir if it doesn't
 * exist yet.
 *
 * @internal
 */
export function ensureThemeAssets(
  theme: ThemeAssets,
  blogOutputDir: string,
  blog: Pick<Blog, 'accentColor' | 'logoUrl' | 'faviconUrl'>,
  write: WriteFile = writeFileAtomic,
): void {
  write(join(blogOutputDir, 'style.css'), brandCss(readFileSync(theme.cssPath, 'utf8'), blog))
  write(
    join(blogOutputDir, 'favicon.svg'),
    brandFavicon(readFileSync(theme.faviconPath, 'utf8'), blog),
  )
}

const EMPTY_SITEMAP =
  '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n</urlset>\n'

/**
 * Add `<meta name="robots" content="noindex">` to a page's head. Every
 * page core writes comes from a theme template with a `</head>`; a page
 * without one is a template bug, so it throws rather than ship indexable.
 *
 * @internal
 */
export function addNoindex(html: string): string {
  const at = html.indexOf('</head>')
  if (at === -1) throw new Error('addNoindex: page has no </head>')
  return html.slice(0, at) + '<meta name="robots" content="noindex" />\n  ' + html.slice(at)
}

export function createRenderer(config: RendererConfig): MutationRenderer {
  const theme = loadTheme('minimal')

  // Normalize baseUrl to always end with `/`. The renderer's baseUrl is
  // also the user-facing blog URL (returned as `blog_url`/`postUrl` and
  // shown in onboarding text + welcome email) — without the slash a
  // browser at `/b/<id>` resolves the relative `style.css` href against
  // the parent `/b/`, breaking CSS. Normalizing here means concat sites
  // are simple (`baseUrl + slug + '/'`) and consumers can pass either
  // form (`https://x.example` or `https://x.example/`) without surprise.
  const baseUrl = config.baseUrl.endsWith('/') ? config.baseUrl : config.baseUrl + '/'

  const blogOutputDir = (blogId: string) => join(config.outputDir, blogId)

  const renders = config.trustedAttachment === undefined ? null : renderCounter(config.store)

  // Every render goes through here. `build` must read all it needs itself,
  // because it can run again. Without attachments its files are written as
  // it makes them.
  //
  // With attachments, a render that read an old approval or post must not
  // write after one that read a newer. So its files are held back, and
  // written only if no other render or removal of the blog finished since
  // before it read anything; otherwise it starts over. The write lock covers
  // that check and the writes, not the build, so the host's callbacks run
  // outside it. Only a render overtaken three times builds under the lock, so
  // that a busy blog can't hold it up for ever.
  //
  // A build can also fail because it was overtaken: a host callback looks up a
  // post that was just deleted. That starts over too, but only if a render
  // finished or the live posts are no longer the ones it read. The posts are
  // compared because a deletion commits before its own renders finish. Any
  // other error is real and thrown at once; under the lock, every error is.
  function renderFiles(
    blogId: string,
    build: (write: WriteFile, readPosts: () => Post[]) => void,
  ): void {
    const readPosts = () => listPublishedPostsForBlog(config.store, blogId)
    if (renders === null) {
      build(writeFileAtomic, readPosts)
      return
    }
    const buildFiles = (read: () => Post[]) => {
      const files: Parameters<WriteFile>[] = []
      build((...file) => files.push(file), read)
      return files
    }
    const finish = (files: Parameters<WriteFile>[]) => {
      renders.add(blogId)
      for (const file of files) writeFileAtomic(...file)
    }
    for (let overtaken = 0; overtaken < 3; overtaken++) {
      const before = renders.read(blogId)
      const seen: Post[][] = []
      let files: Parameters<WriteFile>[]
      try {
        files = buildFiles(() => {
          const posts = readPosts()
          seen.push(posts)
          return posts
        })
      } catch (e) {
        const now = JSON.stringify(readPosts())
        const isStale =
          renders.read(blogId) !== before || seen.some((posts) => JSON.stringify(posts) !== now)
        if (!isStale) throw e
        continue
      }
      const finishIfCurrent = config.store.db.transaction(() => {
        if (renders.read(blogId) !== before) return false
        finish(files)
        return true
      })
      if (finishIfCurrent.immediate()) return
    }
    config.store.db.transaction(() => finish(buildFiles(readPosts))).immediate()
  }

  // Every removal goes through here. With attachments it counts as a finished
  // render: one that read the post before it was taken down then starts over,
  // instead of writing the removed files back.
  function removeFiles(blogId: string, remove: () => void): void {
    if (renders === null) {
      remove()
      return
    }
    config.store.db
      .transaction(() => {
        remove()
        renders.add(blogId)
      })
      .immediate()
  }

  // Identity-default postprocess hook. Platform passes a real transform
  // (analytics injection); self-hosted callers don't, and pay nothing.
  const isIndexable = (blogId: string): boolean => config.indexable?.(blogId) ?? true
  // Every HTML write goes through here: noindex first (when the host says
  // so), then the host's own postprocess.
  const applyPostprocess = (html: string, blogId: string): string => {
    const page = isIndexable(blogId) ? html : addNoindex(html)
    return config.postprocessHtml ? config.postprocessHtml(page, blogId) : page
  }

  // Single source of truth for a post's canonical URL. normalizeBaseUrl
  // strips a trailing slash so concatenation is unambiguous regardless of
  // whether the caller (platform vs self-hosted) passes `https://x.com`
  // or `https://x.com/`.
  const canonicalFor = (slug: string): string => normalizeBaseUrl(config.baseUrl) + '/' + slug + '/'
  const markdownUrlFor = (slug: string): string =>
    normalizeBaseUrl(config.baseUrl) + '/' + slug + '.md'

  const blogRootUrl = (): string => normalizeBaseUrl(config.baseUrl) + '/'

  // Live facts: every place below that reads a post reads it materialised
  // (fact tokens replaced with current values, `updatedAt` the effective
  // modified time), with the blog's facts loaded once per public call.
  // Posts without tokens come back untouched. The stored post never changes.
  type Facts = ReadonlyMap<string, FactRecord>
  const materializeAll = (posts: Post[], facts: Facts): MaterializedPost[] =>
    posts.map((p) => materializePost(p, facts))

  // What a render of the caller's `post` shows. With attachments that is the
  // live post at its slug, from the list this render read: the caller's copy
  // may be from before an edit that is already on disk. Null when the copy is
  // published and nothing is live there now, so a post taken down stays down.
  const postToRender = (
    post: Post,
    published: MaterializedPost[],
    facts: Facts,
  ): MaterializedPost | null => {
    if (renders !== null) {
      const live = published.find((m) => m.post.slug === post.slug)
      if (live !== undefined) return live
      if (post.status === 'published') return null
    }
    return materializePost(post, facts)
  }

  // The static view of the post's approved attachment, when the host has one,
  // and the article above it in the `.md` twin. Both here, so that a body the
  // twin can't carry is refused before the page is written.
  const fallbackFor = ({ post, factsNote }: MaterializedPost) => {
    if (config.trustedAttachment === undefined) return null
    if (post.status !== 'published' || post.translationGroup !== undefined || factsNote) return null
    const trusted = config.trustedAttachment(post)
    // An edit may have landed since this copy of the post was read, and the
    // host's approval may cover only the new text. Checked after the host
    // answers, so posts without an attachment cost no read, and before
    // anything of this output is built.
    if (!trusted || renderedArticleRevision(config.store, post) === null) return null
    return { ...renderFallback(trusted), twinArticle: articleForTwin(post.body) }
  }

  // The one honest line under a post that shows facts, in its language.
  const factsNoteText = (note: { oldestConfirmedAt: string }, lang: string): string =>
    stringsFor(lang).factsNote.replace('{date}', formatDate(note.oldestConfirmedAt, lang))

  // Emit the `<slug>.md` source file for a published post: YAML frontmatter
  // (8 fixed keys, blanks omitted) + the author's markdown body, with fact
  // values in place and the facts note as a last paragraph, or the static
  // view of an approved attachment after the body.
  function renderPostMarkdown(blogId: string, post: Post): void {
    renderFiles(blogId, (write, readPosts) => {
      const blog = getBlogInternal(config.store, blogId)
      const facts = loadBlogFacts(config.store, blogId)
      const published = renders === null ? [] : materializeAll(readPosts(), facts)
      const self = postToRender(post, published, facts)
      if (self !== null) writePostMarkdown(write, blog, self)
    })
  }

  function writePostMarkdown(write: WriteFile, blog: Blog, materialized: MaterializedPost): void {
    const { post, factsNote } = materialized
    const fallback = fallbackFor(materialized)
    const canonical = canonicalFor(post.slug)
    const sameDay = post.publishedAt && post.updatedAt === post.publishedAt ? null : post.updatedAt
    const frontmatter = buildFrontmatter({
      title: post.title,
      slug: post.slug,
      language: resolveLanguage(post, blog),
      date: post.publishedAt ?? null,
      updated: sameDay,
      author: post.author ?? null,
      description: resolveDescription(post) || null,
      canonical,
      tags: post.tags,
    })
    const note = factsNote ? `\n\n${factsNoteText(factsNote, resolveLanguage(post, blog))}` : ''
    // Never both: a post showing facts has no view.
    const article = fallback
      ? `${fallback.twinArticle}\n\n${fallback.markdown}`
      : `${post.body}${note}`
    const content = `${frontmatter}\n\n${article}\n`
    write(join(blogOutputDir(blog.id), `${post.slug}.md`), content)
  }

  function deletePostMarkdown(blogId: string, slug: string): void {
    // ENOENT-tolerant: missing file is the desired end state.
    removeFiles(blogId, () => {
      rmSync(join(config.outputDir, blogId, `${slug}.md`), { force: true })
    })
  }

  // Emit the per-blog manifest files together. They all read the same
  // published-posts list, so one method is cheaper than several.
  function renderManifests(blogId: string): void {
    renderFiles(blogId, (write, readPosts) => {
      const blog = getBlogInternal(config.store, blogId)
      writeManifests(write, blog, readPosts(), loadBlogFacts(config.store, blogId))
    })
  }

  function writeManifests(write: WriteFile, blog: Blog, published: Post[], facts: Facts): void {
    const blogId = blog.id
    const blogDir = blogOutputDir(blogId)

    // Newest-first by publishedAt — same order users see on the home page.
    const materialized = materializeAll(
      published.slice().sort((a, b) => {
        const ap = a.publishedAt ?? a.createdAt
        const bp = b.publishedAt ?? b.createdAt
        return bp.localeCompare(ap)
      }),
      facts,
    )
    const all = materialized.map((m) => m.post)

    const root = blogRootUrl()
    const languages = listBlogLanguages(config.store, blogId)
    const rootLang = languages[0]
    const latestUpdatedAt = (posts: Post[]): string =>
      posts.length > 0
        ? posts.map((p) => p.updatedAt).sort((a, b) => b.localeCompare(a))[0]
        : blog.createdAt

    // llms.txt — every published post, all languages
    const llmsTxt = buildLlmsTxt({
      blog,
      posts: all.map((p) => ({
        title: p.title,
        canonicalUrl: canonicalFor(p.slug),
        description: resolveDescription(p),
        publishedAt: p.publishedAt ?? p.createdAt,
      })),
    })
    write(join(blogDir, 'llms.txt'), llmsTxt)

    const rssItem = (m: MaterializedPost) => {
      const { post: p, bodyHtml, factsNote } = m
      const fallback = fallbackFor(m)
      return {
        title: p.title,
        canonicalUrl: canonicalFor(p.slug),
        description: resolveDescription(p),
        publishedAt: p.publishedAt ?? p.createdAt,
        // A post showing facts can change without its author touching it,
        // so its item says when (`<atom:updated>`); same-value confirmations
        // never move it. Other posts' items stay as they always were.
        ...(factsNote && instant(p.updatedAt) > instant(p.publishedAt ?? p.createdAt)
          ? { updatedAt: new Date(instant(p.updatedAt)).toISOString() }
          : {}),
        author: p.author,
        bodyHtml:
          bodyHtml({ embeds: false }) +
          (factsNote
            ? `<p>${escapeHtml(factsNoteText(factsNote, resolveLanguage(p, blog)))}</p>\n`
            : '') +
          (fallback ? `<p>${escapeHtml(fallback.feedText)}</p>\n` : ''),
      }
    }

    // `/feed.xml` — the 20 newest posts in every language, as it has
    // always been, so existing subscriptions never change meaning; the
    // channel `<language>` is the root language.
    write(
      join(blogDir, 'feed.xml'),
      buildRssFeed({
        blog: { ...blog, language: rootLang },
        blogRoot: root,
        feedUrl: root + 'feed.xml',
        posts: materialized.slice(0, 20).map(rssItem),
      }),
    )

    // On a multilingual blog, one feed per language at a stable URL,
    // `lang/<tag>/feed.xml` — root language included, so a subscription
    // survives the root changing. Filter first, then cap at 20, so a
    // small language is never crowded out.
    if (languages.length > 1) {
      for (const lang of languages) {
        const dir = join(blogDir, 'lang', languageSegment(lang))
        const home = root + 'lang/' + languageSegment(lang) + '/'
        const feedXml = buildRssFeed({
          blog: { ...blog, language: lang },
          blogRoot: home,
          feedUrl: home + 'feed.xml',
          posts: materialized
            .filter((m) => resolveLanguage(m.post, blog) === lang)
            .slice(0, 20)
            .map(rssItem),
        })
        write(join(dir, 'feed.xml'), feedXml)
      }
    }

    // sitemap.xml — the root, every other language's home, every
    // published post; no cap. A blog kept out of search lists nothing.
    const indexable = isIndexable(blogId)
    const sitemapXml = buildSitemap({
      blogRoot: root,
      homes: languages.slice(1).map((lang) => ({
        url: homeUrl(root, lang, rootLang),
        updatedAt: latestUpdatedAt(all.filter((p) => resolveLanguage(p, blog) === lang)),
      })),
      posts: all.map((p) => ({ canonicalUrl: canonicalFor(p.slug), updatedAt: p.updatedAt })),
      updatedAt: latestUpdatedAt(all),
    })
    write(join(blogDir, 'sitemap.xml'), indexable ? sitemapXml : EMPTY_SITEMAP)

    // robots.txt — allow all, AI crawlers named, point at the sitemap.
    // Only takes effect when the blog is served at a host root. A file
    // without our header is the operator's crawl policy: leave it alone.
    const robotsPath = join(blogDir, 'robots.txt')
    if (isRendererRobotsTxt(robotsPath)) {
      write(robotsPath, buildRobotsTxt({ sitemapUrl: indexable ? root + 'sitemap.xml' : null }))
    }
  }

  // Single template render path for a post page, shared by renderPost
  // (one post) and renderBlogPosts (every published post). `published`
  // is the blog's newest-first published list; it feeds the "More from
  // this blog" block and the translation group. `languages` is the
  // blog's language list (root first). Caller has already run
  // ensureThemeAssets.
  function writePostHtml(
    write: WriteFile,
    blog: Blog,
    blogDir: string,
    materialized: MaterializedPost,
    published: Post[],
    languages: string[],
    images: HostedImages,
  ): void {
    const { post, bodyHtml, factsNote } = materialized
    const fallback = fallbackFor(materialized)
    const canonicalUrl = canonicalFor(post.slug)
    const rootLang = languages[0]

    // The page is in the post's effective language: its own override,
    // else the blog default. Dates, chrome strings, and direction follow.
    const lang = resolveLanguage(post, blog)
    const dir = textDirection(lang)
    const strings = stringsFor(lang)

    // Published members of this post's translation group (self included),
    // in the blog's language order. Drafts have no URL and are not here.
    const members =
      post.translationGroup === undefined
        ? [post]
        : published
            .filter((p) => p.translationGroup === post.translationGroup)
            .sort(
              (a, b) =>
                languages.indexOf(resolveLanguage(a, blog)) -
                languages.indexOf(resolveLanguage(b, blog)),
            )
    const alternates = members.map((p) => ({
      language: resolveLanguage(p, blog),
      url: canonicalFor(p.slug),
    }))
    const sameLanguage = published.filter((p) => resolveLanguage(p, blog) === lang)

    // Home link: `..` on a monolingual blog, as ever. On a multilingual
    // blog a post links to its own language's stable home under `lang/`
    // (the root language has one too), never to `/`, which a consumer may
    // negotiate — a reader who chose a language keeps it while navigating.
    const blogHomeHref = languages.length === 1 ? '..' : `../lang/${languageSegment(lang)}/`
    const postBody = bodyHtml()
    const languageEntries = members.map((p) => ({
      language: resolveLanguage(p, blog),
      href: `../${p.slug}/`,
    }))

    const html = render(theme.post, {
      lang,
      dir,
      blogName: blogDisplayName(blog),
      mastheadName: renderMastheadName(blogDisplayName(blog), blog),
      faviconLink: renderFaviconLink(blog, '../favicon.svg'),
      // <title> is the search result and follows seoTitle; the <h1> stays post.title.
      pageTitle: resolvePageTitle(post, blog),
      postTitle: post.title,
      postPublishedAt: post.publishedAt ?? '',
      postPublishedAtDisplay: formatDate(post.publishedAt, lang),
      themeCssHref: '../style.css',
      blogHomeHref,
      canonicalUrl,
      feedUrl: blogRootUrl() + 'feed.xml',
      // Only published posts have a `<slug>.md` (renderPost skips drafts).
      markdownAlternate:
        post.status === 'published'
          ? `<link rel="alternate" type="text/markdown" href="${escapeHtml(markdownUrlFor(post.slug))}">`
          : '',
      alternates: renderAlternates(alternates, rootLang),
      seoMeta: buildSeoMeta({
        post,
        blog,
        canonicalUrl,
        alternateLanguages:
          members.length > 1 ? alternates.map((a) => a.language).filter((l) => l !== lang) : [],
      }),
      jsonLd: buildJsonLd({ post, blog, canonicalUrl }),
      coverImage: renderCoverImage(post.coverImage, post.title, images),
      translations: renderLanguageNav(languageEntries, lang, strings.otherLanguages),
      languageMenu: renderLanguageMenu(languageEntries, lang, strings.otherLanguages),
      // The attachment's view stays out of `toc` below: the rail brings a
      // script, and an attachment must never be what adds one to a page.
      postBody:
        addBodyPictures(postBody, images, canonicalUrl, !post.coverImage) +
        renderSocialScript(postBody, strings) +
        (fallback?.html ?? ''),
      factsNote: factsNote
        ? `<p class="facts-note">${escapeHtml(factsNoteText(factsNote, lang))}</p>`
        : '',
      toc: renderToc(postBody, lang, strings.contents),
      tagList: renderTagList(post.tags),
      moreFrom: renderMoreFrom(post, sameLanguage, strings.moreFrom),
      poweredBy: renderPoweredBy(),
      parentSiteLink: renderParentSiteLink(blog.parentSiteUrl, strings.mainSite, dir),
    })

    write(join(blogDir, post.slug, 'index.html'), applyPostprocess(html, blog.id))
  }

  return {
    baseUrl,
    rendersAttachments: config.trustedAttachment !== undefined,
    // The same test the outputs use, so the two can't disagree.
    showsAttachment: (post) =>
      fallbackFor(materializePost(post, loadBlogFacts(config.store, post.blogId))) !== null,

    renderPost(blogId, post) {
      renderFiles(blogId, (write, readPosts) => {
        const blog = getBlogInternal(config.store, blogId)
        const blogDir = blogOutputDir(blogId)

        // ensureThemeAssets BEFORE HTML write — see spec's Render sequencing section
        ensureThemeAssets(theme, blogDir, blog, write)

        const facts = loadBlogFacts(config.store, blogId)
        const published = materializeAll(readPosts(), facts)
        const self = postToRender(post, published, facts)
        if (self === null) return
        writePostHtml(
          write,
          blog,
          blogDir,
          self,
          published.map((m) => m.post),
          listBlogLanguages(config.store, blogId),
          loadHostedImages(config.store, blogId, baseUrl),
        )

        // Phase 2 — emit the .md sibling and refresh the per-blog manifests
        // whenever a published post is rendered. Drafts skip both (no
        // canonical URL, would break feed.xml).
        if (self.post.status === 'published') {
          writePostMarkdown(write, blog, self)
          writeManifests(write, blog, readPosts(), facts)
        }
      })
    },

    renderBlogPosts(blogId) {
      renderFiles(blogId, (write, readPosts) => {
        const blog = getBlogInternal(config.store, blogId)
        const blogDir = blogOutputDir(blogId)

        ensureThemeAssets(theme, blogDir, blog, write)

        const published = materializeAll(readPosts(), loadBlogFacts(config.store, blogId))
        const posts = published.map((m) => m.post)
        const languages = listBlogLanguages(config.store, blogId)
        const images = loadHostedImages(config.store, blogId, baseUrl)
        for (const m of published) {
          writePostHtml(write, blog, blogDir, m, posts, languages, images)
          if (config.trustedAttachment !== undefined) writePostMarkdown(write, blog, m)
        }
      })
    },

    renderBlog(blogId) {
      renderFiles(blogId, (write, readPosts) => {
        const blog = getBlogInternal(config.store, blogId)
        const blogDir = blogOutputDir(blogId)

        ensureThemeAssets(theme, blogDir, blog, write)

        const facts = loadBlogFacts(config.store, blogId)
        const posts = materializeAll(readPosts(), facts).map((m) => m.post)
        const languages = listBlogLanguages(config.store, blogId)
        const rootLang = languages[0]
        const root = blogRootUrl()
        const images = loadHostedImages(config.store, blogId, baseUrl)

        // The slug `lang` is refused for new posts (POST_SLUG_RESERVED); a
        // post written before that rule would share `lang/` with the home
        // pages. Refuse to write over it rather than corrupt either.
        if (languages.length > 1 && existsSync(join(blogDir, 'lang.md'))) {
          throw new Error(
            `Blog ${blogId}: a post with slug "lang" occupies the per-language home directory; rename that post before publishing in more than one language`,
          )
        }

        const homes = languages.map((l) => ({ language: l, url: homeUrl(root, l, rootLang) }))

        // The pages to write. `/` is the root language's canonical home. On
        // a multilingual blog every language — the root included — also has
        // a stable home at `lang/<tag>/`, so its URL and feed survive the
        // root changing (which a publish can cause, see listBlogLanguages).
        // The root language's `lang/` copy is a duplicate: it points its
        // canonical at `/` and carries no hreflang of its own.
        const pages: {
          lang: string
          dir: string
          prefix: string
          canonical: boolean
          feedUrl: string
        }[] = [
          { lang: rootLang, dir: blogDir, prefix: '', canonical: true, feedUrl: root + 'feed.xml' },
          ...(languages.length > 1
            ? languages.map((l) => ({
                lang: l,
                dir: join(blogDir, 'lang', languageSegment(l)),
                prefix: '../../',
                canonical: l !== rootLang,
                feedUrl: root + 'lang/' + languageSegment(l) + '/feed.xml',
              }))
            : []),
        ]

        // Each home page is in its language: its posts, its chrome strings,
        // its `lang`/`dir`, its dates.
        for (const page of pages) {
          const { lang, prefix } = page
          const dirAttr = textDirection(lang)
          const strings = stringsFor(lang)
          const languageEntries = languages.map((l) => ({
            language: l,
            href: `${prefix}lang/${languageSegment(l)}/`,
          }))

          const html = render(theme.index, {
            lang,
            dir: dirAttr,
            blogName: blogDisplayName(blog),
            mastheadName: renderMastheadName(blogDisplayName(blog), blog),
            themeCssHref: prefix + 'style.css',
            faviconLink: renderFaviconLink(blog, prefix + 'favicon.svg'),
            canonicalUrl: homeUrl(root, lang, rootLang),
            // `/` → the all-languages feed; `lang/<tag>/` → that language's.
            feedUrl: page.feedUrl,
            alternates: page.canonical ? renderAlternates(homes, rootLang) : '',
            languageNav: renderLanguageNav(languageEntries, lang, strings.otherLanguages),
            languageMenu: renderLanguageMenu(languageEntries, lang, strings.otherLanguages),
            postList: renderPostList(
              posts.filter((p) => resolveLanguage(p, blog) === lang),
              lang,
              root,
              prefix,
              images,
            ),
            poweredBy: renderPoweredBy(),
            parentSiteLink: renderParentSiteLink(blog.parentSiteUrl, strings.mainSite, dirAttr),
          })

          write(join(page.dir, 'index.html'), applyPostprocess(html, blogId))
        }

        // Every page links /feed.xml, but the manifests are otherwise written
        // only when a post's lifecycle changes. A blog with no published posts
        // gets them here (an empty feed, so the link never 404s), rewritten
        // every time because nothing else would carry a new baseUrl or title
        // into them. With posts, a missing feed is written once.
        if (posts.length === 0 || !existsSync(join(blogDir, 'feed.xml'))) {
          writeManifests(write, blog, readPosts(), facts)
        }
      })
    },

    pruneLanguageHomes(blogId) {
      removeFiles(blogId, () => {
        const langDir = join(config.outputDir, blogId, 'lang')
        if (!existsSync(langDir)) return
        // `lang/` holds only what renderBlog and renderManifests wrote: one
        // directory per language with published posts while the blog is
        // multilingual, none once it is back to one language.
        const languages = listBlogLanguages(config.store, blogId)
        const keep = new Set(languages.length > 1 ? languages.map(languageSegment) : [])
        // Directories only: a post written before the slug `lang` was
        // reserved owns `lang/index.html` (a file), and that is not ours to
        // remove. `lang/` itself goes only when nothing at all is left.
        for (const entry of readdirSync(langDir, { withFileTypes: true })) {
          if (entry.isDirectory() && !keep.has(entry.name)) {
            rmSync(join(langDir, entry.name), { recursive: true, force: true })
          }
        }
        if (readdirSync(langDir).length === 0) rmSync(langDir, { recursive: true, force: true })
      })
    },

    removePostFiles(blogId, slug) {
      removeFiles(blogId, () => {
        const postDir = join(config.outputDir, blogId, slug)
        if (slug !== 'lang') {
          rmSync(postDir, { recursive: true, force: true })
          return
        }
        // A post written before the slug `lang` was reserved shares this
        // directory with the language homes. Only its page is its own.
        rmSync(join(postDir, 'index.html'), { force: true })
        if (existsSync(postDir) && readdirSync(postDir).length === 0) {
          rmSync(postDir, { recursive: true, force: true })
        }
      })
    },
    renderPostMarkdown,
    deletePostMarkdown,
    renderManifests,
    mediaDir(blogId) {
      return join(config.outputDir, blogId, '_media')
    },
  }
}
