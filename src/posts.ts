import { getBlogInternal } from './blogs.js'
import { isoTimestamp } from './time.js'
import type { Store } from './db/store.js'
import { SlopItError } from './errors.js'
import { blogFactNames, drainFactRender } from './facts.js'
import { generateShortId, generateSlug } from './ids.js'
import { autoExcerpt } from './rendering/excerpt.js'
import { scanFacts, validatePostFacts } from './rendering/facts.js'
import { placeUnderLimit, type PublishLimit, type PublishLimited } from './publish-limit.js'
import type { MutationRenderer } from './rendering/generator.js'
import { PostInputSchema, type Blog, type Post, type PostInput } from './schema/index.js'
import { PostPatchSchema, type PostPatchInput } from './schema/index.js'

/**
 * Pure predicate: was this error SQLite's UNIQUE constraint failing on
 * posts.blog_id + posts.slug (the compound key)? Used inside createPost's
 * INSERT catch to map the narrow case to SlopItError(POST_SLUG_CONFLICT)
 * while letting other UNIQUE errors (posts.id, api_keys.*) bubble raw.
 *
 * @internal — exported for unit testing; not re-exported from src/index.ts.
 */
export function isPostSlugConflict(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err as NodeJS.ErrnoException).code === 'SQLITE_CONSTRAINT_UNIQUE' &&
    err.message.includes('posts.blog_id, posts.slug')
  )
}

// Re-exported for the tests that have always imported it from here.
export { autoExcerpt }

/**
 * Consumer policy consulted when a write links a post into a translation
 * group (`translationOf` with a slug). Same shape as the signup
 * `nameValidator`: the consumer decides, core turns a rejection into a
 * structured `TRANSLATIONS_DISABLED` error with `reason` as the message.
 * Core does not know why a consumer might refuse (the hosted platform
 * gates this by plan); it only knows a consumer may.
 */
export type TranslationPolicy = (blog: Blog) => { ok: true } | { ok: false; reason: string }

export interface PostWriteOptions {
  translationPolicy?: TranslationPolicy
  /**
   * Host publishing pace (see publish-limit.ts). A write that would make
   * a post live or schedule it, on a day already at the limit, stores it
   * as a scheduled draft on the earliest day with room and returns
   * `limited`. Absent: no limit.
   */
  publishLimit?: PublishLimit
}

/** What a post write returns. `limited` only when the publish limit moved the post. */
export interface PostWriteResult {
  post: Post
  postUrl?: string
  limited?: PublishLimited
}

/**
 * `lang` is the directory of the per-language home pages
 * (`/lang/<tag>/index.html`, `/lang/<tag>/feed.xml`). A post with that
 * slug would share the directory, so the slug is refused for new posts.
 * One reserved word keeps post slugs and language homes in disjoint
 * namespaces without reserving every language code as a slug.
 */
const RESERVED_SLUGS = new Set(['lang'])

const POST_COLUMNS = `id, blog_id, slug, title, body, excerpt, tags, status,
              seo_title, seo_description, author, cover_image, language,
              translation_group, published_at, publish_at, created_at, updated_at`

interface PostRow {
  id: string
  blog_id: string
  slug: string
  title: string
  body: string
  excerpt: string | null
  tags: string
  status: 'draft' | 'published'
  seo_title: string | null
  seo_description: string | null
  author: string | null
  cover_image: string | null
  language: string | null
  translation_group: string | null
  published_at: string | null
  publish_at: string | null
  created_at: string
  updated_at: string
}

function rowToPost(row: PostRow): Post {
  return {
    id: row.id,
    blogId: row.blog_id,
    slug: row.slug,
    title: row.title,
    body: row.body,
    excerpt: row.excerpt ?? undefined,
    tags: JSON.parse(row.tags) as string[],
    status: row.status,
    seoTitle: row.seo_title ?? undefined,
    seoDescription: row.seo_description ?? undefined,
    author: row.author ?? undefined,
    coverImage: row.cover_image ?? undefined,
    language: row.language ?? undefined,
    translationGroup: row.translation_group ?? undefined,
    publishedAt: isoTimestamp(row.published_at),
    publishAt: row.publish_at ?? undefined,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  }
}

/**
 * Returns published posts for a blog, newest-first by published_at.
 * Drafts excluded. Used by the renderer to build the blog index.
 *
 * @internal
 */
export function listPublishedPostsForBlog(store: Store, blogId: string): Post[] {
  const rows = store.db
    .prepare(
      `SELECT ${POST_COLUMNS}
         FROM posts
        WHERE blog_id = ? AND status = 'published'
        ORDER BY published_at DESC, rowid DESC`,
    )
    .all(blogId) as PostRow[]
  return rows.map(rowToPost)
}

/**
 * Languages a blog publishes in, root language first, the rest
 * alphabetical. The root language is the blog's default when at least
 * one published post is in it; otherwise the language with the most
 * published posts (tie: alphabetical), so `/` is always the most useful
 * page rather than an empty state on a blog whose stored default has
 * drifted from what it actually publishes. A blog with no published
 * posts reports `[blog.language]`. Never empty.
 *
 * The renderer builds one home page and feed per entry; the hosted
 * platform uses the same list to pick a visitor's home page.
 */
export function listBlogLanguages(store: Store, blogId: string): string[] {
  const blog = getBlogInternal(store, blogId)
  const rows = store.db
    .prepare(
      `SELECT COALESCE(p.language, b.language) AS lang, COUNT(*) AS n
         FROM posts p JOIN blogs b ON b.id = p.blog_id
        WHERE p.blog_id = ? AND p.status = 'published'
        GROUP BY lang`,
    )
    .all(blogId) as { lang: string; n: number }[]
  if (rows.length === 0) return [blog.language]

  const byTag = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  const root = rows.some((r) => r.lang === blog.language)
    ? blog.language
    : rows.slice().sort((a, b) => b.n - a.n || byTag(a.lang, b.lang))[0].lang
  const others = rows
    .map((r) => r.lang)
    .filter((l) => l !== root)
    .sort(byTag)
  return [root, ...others]
}

/**
 * Public read: fetch a single post by (blogId, slug). Drafts are
 * included (unlike listPublishedPostsForBlog). Throws POST_NOT_FOUND.
 */
export function getPost(store: Store, blogId: string, slug: string): Post {
  const row = store.db
    .prepare(`SELECT ${POST_COLUMNS} FROM posts WHERE blog_id = ? AND slug = ?`)
    .get(blogId, slug) as PostRow | undefined

  if (!row) {
    throw new SlopItError('POST_NOT_FOUND', `Post "${slug}" does not exist in blog "${blogId}"`, {
      blogId,
      slug,
    })
  }
  return rowToPost(row)
}

/**
 * Public read: list posts in a blog, optionally filtered by status.
 * Default (no status filter) returns published only, newest first.
 * status='draft' returns drafts, newest-first by created_at.
 */
export function listPosts(
  store: Store,
  blogId: string,
  opts?: { status?: 'draft' | 'published' },
): Post[] {
  const status = opts?.status ?? 'published'
  const orderBy = status === 'published' ? 'published_at DESC' : 'created_at DESC'

  const rows = store.db
    .prepare(
      `SELECT ${POST_COLUMNS}
         FROM posts
        WHERE blog_id = ? AND status = ?
        ORDER BY ${orderBy}`,
    )
    .all(blogId, status) as PostRow[]
  return rows.map(rowToPost)
}

// -----------------------------------------------------------------------------
// Translation groups
// -----------------------------------------------------------------------------

/**
 * Where a write leaves a post's group membership. `adopt` names the
 * target post to bring into the group when it had none yet, with the
 * `language` it stored before (NULL = inherited) so compensation can
 * put it back.
 */
interface TranslationLink {
  group: string | null
  adopt: { id: string; language: string | null } | null
}

const NO_LINK: TranslationLink = { group: null, adopt: null }

/**
 * Resolve `translationOf` (a slug in the same blog) into the group the
 * writing post joins. Consults the consumer's policy first; then the
 * target must exist in *this* blog (getPost is blog-scoped, so a slug
 * from another tenant is simply not found); a post cannot translate
 * itself.
 */
function resolveTranslationOf(
  store: Store,
  blog: Blog,
  translationOf: string,
  selfId: string | null,
  policy: TranslationPolicy | undefined,
): TranslationLink {
  if (policy !== undefined) {
    const verdict = policy(blog)
    if (!verdict.ok) {
      throw new SlopItError('TRANSLATIONS_DISABLED', verdict.reason, { translationOf })
    }
  }
  const target = getPost(store, blog.id, translationOf)
  if (selfId !== null && target.id === selfId) {
    throw new SlopItError('BAD_REQUEST', 'A post cannot be a translation of itself', {
      translationOf,
    })
  }
  return {
    group: target.translationGroup ?? generateShortId(),
    adopt:
      target.translationGroup === undefined
        ? { id: target.id, language: target.language ?? null }
        : null,
  }
}

/**
 * Bring the target post into `group`, freezing its language at its
 * current effective value so group membership never depends on the blog
 * default (which can change). Runs inside the caller's transaction.
 */
function adoptIntoGroup(store: Store, blog: Blog, link: TranslationLink): void {
  if (link.adopt === null) return
  store.db
    .prepare(
      'UPDATE posts SET translation_group = ?, language = COALESCE(language, ?) WHERE id = ?',
    )
    .run(link.group, blog.language, link.adopt.id)
}

/** Reverse of adoptIntoGroup, for compensation after a failed render. */
function unadopt(store: Store, link: TranslationLink): void {
  if (link.adopt === null) return
  store.db
    .prepare('UPDATE posts SET translation_group = NULL, language = ? WHERE id = ?')
    .run(link.adopt.language, link.adopt.id)
}

/**
 * One post per language per group. Preflight inside the write
 * transaction (after the adopt write, so the target's now-explicit
 * language is visible) to name the existing member in the error; the
 * partial unique index in migration 010 is the backstop.
 */
function assertLanguageFree(
  store: Store,
  blogId: string,
  group: string,
  language: string,
  selfId: string,
): void {
  const taken = store.db
    .prepare(
      'SELECT slug FROM posts WHERE blog_id = ? AND translation_group = ? AND language = ? AND id != ?',
    )
    .get(blogId, group, language, selfId) as { slug: string } | undefined
  if (taken) {
    throw new SlopItError(
      'TRANSLATION_CONFLICT',
      `This translation group already has a post in "${language}": "${taken.slug}"`,
      { language, slug: taken.slug },
    )
  }
}

/**
 * Re-derive every blog-level page from the rows as they stand now: home
 * pages, manifests and feeds, every post page, then prune stale language
 * homes. Used after a compensated write failure so public output matches
 * the restored rows — a failed publish must not leave a readable page, a
 * feed entry or a language home behind (Codex audit 2026-09-16, #1).
 *
 * @internal
 */
export function rederiveBlogOutput(renderer: MutationRenderer, blogId: string): unknown[] {
  return attemptAll([
    () => renderer.renderBlog(blogId),
    () => renderer.renderManifests(blogId),
    () => renderer.renderBlogPosts(blogId),
    () => renderer.pruneLanguageHomes(blogId),
  ])
}

/**
 * Run compensation steps independently: one failing step never stops
 * the rest (a home page that cannot be rewritten is no reason to leave
 * a stale language directory behind). Returns the failures, in order.
 *
 * @internal
 */
export function attemptAll(steps: readonly (() => void)[]): unknown[] {
  const failures: unknown[] = []
  for (const step of steps) {
    try {
      step()
    } catch (e) {
      failures.push(e)
    }
  }
  return failures
}

/**
 * Rethrow the error that started a compensation. When compensation
 * itself was incomplete, say so loudly in the thrown message and on the
 * console, with the original as `cause`, so an operator knows there is
 * something to clean up rather than a merely failed request.
 *
 * @internal
 */
export function rethrowWithRecovery(original: unknown, failures: readonly unknown[]): never {
  if (failures.length === 0) throw original
  const text = (e: unknown) => (e instanceof Error ? e.message : String(e))
  console.error('[slopit] compensation incomplete after a failed write:', ...failures)
  throw new Error(`${text(original)} (compensation incomplete: ${failures.map(text).join('; ')})`, {
    cause: original,
  })
}

/** Furthest ahead a post can be scheduled. */
export const MAX_SCHEDULE_DAYS = 90

/**
 * Where the publish limit puts a post that wants to go live at `wantAt`
 * (null: now). null = proceed as asked. Call inside the write transaction.
 */
function placeForWrite(
  store: Store,
  blog: Blog,
  opts: PostWriteOptions | undefined,
  wantAt: string | null,
  selfId: string | null,
) {
  const now = Date.now()
  return placeUnderLimit(
    store,
    blog,
    opts?.publishLimit,
    wantAt !== null ? Date.parse(wantAt) : now,
    now + MAX_SCHEDULE_DAYS * 86_400_000,
    selfId,
  )
}

/**
 * Validate a requested publish time and return it normalised to UTC ISO.
 * It must be in the future and at most MAX_SCHEDULE_DAYS ahead, so a blog
 * can't queue up a year of posts in one call.
 *
 * @internal
 */
export function resolvePublishAt(value: string, now = Date.now()): string {
  const at = Date.parse(value)
  if (Number.isNaN(at) || at <= now) {
    throw new SlopItError('PUBLISH_AT_INVALID', 'publishAt must be in the future', {
      publishAt: value,
      now: new Date(now).toISOString(),
    })
  }
  if (at > now + MAX_SCHEDULE_DAYS * 86_400_000) {
    throw new SlopItError(
      'PUBLISH_AT_INVALID',
      `publishAt can be at most ${MAX_SCHEDULE_DAYS} days ahead`,
      { publishAt: value, maxDays: MAX_SCHEDULE_DAYS },
    )
  }
  return new Date(at).toISOString()
}

/**
 * Create a post. For published posts, also renders the post page + blog
 * index + CSS to disk, and returns a postUrl. For drafts, writes the DB
 * row only and returns { post } without postUrl.
 *
 * See docs/superpowers/specs/2026-04-22-create-post-design.md for the full
 * contract. If rendering fails, createPost compensates: the row (and an
 * adopted translation target) is restored, the new post's files are
 * removed, and every blog-level page is re-derived from the restored rows.
 * Compensation is best-effort: if the DELETE or the re-render also fails
 * (DB corruption, I/O failure), operator cleanup is needed.
 *
 * `translationOf` links the new post into the target's translation group
 * (docs/superpowers/specs/2026-09-15-translations-design.md): the target
 * is adopted into a fresh group if it had none, both rows end up with an
 * explicit `language`, and compensation restores the target too.
 */
export function createPost(
  store: Store,
  renderer: MutationRenderer,
  blogId: string,
  input: PostInput,
  opts?: PostWriteOptions,
): PostWriteResult {
  const parsed = PostInputSchema.parse(input)
  // A scheduled post is stored as a draft until publishDuePosts flips it,
  // whatever `status` said (it defaults to "published").
  const publishAt = parsed.publishAt !== undefined ? resolvePublishAt(parsed.publishAt) : null
  if (publishAt !== null) parsed.status = 'draft'

  // Step 2: blog exists (throws BLOG_NOT_FOUND with details.blogId)
  const blog = getBlogInternal(store, blogId)

  // Live facts: finish a pending fact render first, then check where this
  // write's fact tokens sit (and, for a published post, that they exist).
  drainFactRender(store, renderer, blogId)
  validatePostFacts(
    parsed.body,
    {
      title: parsed.title,
      slug: parsed.slug,
      excerpt: parsed.excerpt,
      tags: parsed.tags,
      seoTitle: parsed.seoTitle,
      seoDescription: parsed.seoDescription,
      author: parsed.author,
      coverImage: parsed.coverImage,
    },
    // A scheduled post will publish unattended, so its facts must exist now.
    parsed.status === 'published' || publishAt !== null,
    blogFactNames(store, blogId),
  )

  // Step 3: resolve slug (superRefine already rejected empty auto-slug)
  const slug = parsed.slug ?? generateSlug(parsed.title)
  if (RESERVED_SLUGS.has(slug)) {
    throw new SlopItError(
      'POST_SLUG_RESERVED',
      `Slug "${slug}" is reserved for the per-language home pages; choose another slug`,
      { slug },
    )
  }

  // Step 4: derived fields. A group member always stores its language.
  const link =
    parsed.translationOf !== undefined
      ? resolveTranslationOf(store, blog, parsed.translationOf, null, opts?.translationPolicy)
      : NO_LINK
  const language =
    link.group !== null ? (parsed.language ?? blog.language) : (parsed.language ?? null)
  const id = generateShortId()
  // A body that uses live facts and has no excerpt of its own stores none:
  // rendering derives it from the body each time, with current values and
  // only the live tokens substituted (rendering/facts.ts materializePost).
  const excerpt =
    parsed.excerpt ?? (scanFacts(parsed.body).length > 0 ? null : autoExcerpt(parsed.body))
  const tagsJson = JSON.stringify(parsed.tags)

  // Step 5: transactional INSERT with preflight + narrow-match. The target
  // adoption and the language-uniqueness preflight ride in the same
  // transaction, so a conflict rolls the adoption back with it.
  const tx = store.db.transaction(() => {
    const exists = store.db
      .prepare('SELECT 1 FROM posts WHERE blog_id = ? AND slug = ?')
      .get(blogId, slug)
    if (exists) {
      throw new SlopItError('POST_SLUG_CONFLICT', `Slug "${slug}" is already taken in this blog`, {
        slug,
      })
    }
    // Publish limit: over the host's pace, the post becomes a scheduled
    // draft on the earliest day with room. Counted in this transaction so
    // two writes can't both take the last slot.
    const placed =
      parsed.status === 'published' || publishAt !== null
        ? placeForWrite(store, blog, opts, publishAt, null)
        : null
    const status = placed !== null ? 'draft' : parsed.status
    const publishedAt = status === 'published' ? new Date().toISOString() : null
    adoptIntoGroup(store, blog, link)
    if (link.group !== null) assertLanguageFree(store, blogId, link.group, language!, id)
    try {
      store.db
        .prepare(
          `INSERT INTO posts (
             id, blog_id, slug, title, body, excerpt, tags, status,
             seo_title, seo_description, author, cover_image, language,
             translation_group, published_at, publish_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          blogId,
          slug,
          parsed.title,
          parsed.body,
          excerpt,
          tagsJson,
          status,
          parsed.seoTitle ?? null,
          parsed.seoDescription ?? null,
          parsed.author ?? null,
          parsed.coverImage ?? null,
          language,
          link.group,
          publishedAt,
          placed?.publishAt ?? publishAt,
        )
    } catch (e) {
      if (isPostSlugConflict(e)) {
        throw new SlopItError(
          'POST_SLUG_CONFLICT',
          `Slug "${slug}" is already taken in this blog`,
          { slug },
        )
      }
      throw e
    }
    return placed?.limited
  })
  // IMMEDIATE takes the write lock before the count, so another process
  // writing the same file can't count the same free slot.
  const limited = opts?.publishLimit !== undefined ? tx.immediate() : tx()

  // Hydrate the row we just wrote
  const post = rowToPost(
    store.db.prepare(`SELECT ${POST_COLUMNS} FROM posts WHERE id = ?`).get(id) as PostRow,
  )

  // Render (published only) with compensation on failure. renderBlogPosts
  // refreshes every sibling page's "More from this blog" block and, for
  // translations, the hreflang links and language switcher.
  if (post.status === 'published') {
    try {
      renderer.renderPost(blogId, post)
      renderer.renderBlog(blogId)
      renderer.renderBlogPosts(blogId)
      // A publish can make another language the root (listBlogLanguages),
      // moving its home from lang/<tag>/ to /. Destructive, so last.
      renderer.pruneLanguageHomes(blogId)
    } catch (renderErr) {
      const failures: unknown[] = []
      let rolledBack = false
      try {
        store.db.transaction(() => {
          store.db.prepare('DELETE FROM posts WHERE id = ?').run(id)
          unadopt(store, link)
        })()
        rolledBack = true
      } catch (e) {
        failures.push(e)
      }
      // Public output must not outlive the row: drop what renderPost
      // wrote for this post (only once the row is really gone — while it
      // exists, its files are what the rows describe), then rebuild the
      // pages that embedded it (homes, feeds, sibling hreflang) from the
      // rows as they stand. Every step runs even if another fails.
      if (rolledBack) {
        failures.push(
          ...attemptAll([
            () => renderer.removePostFiles(blogId, slug),
            () => renderer.deletePostMarkdown(blogId, slug),
          ]),
        )
      }
      failures.push(...rederiveBlogOutput(renderer, blogId))
      rethrowWithRecovery(renderErr, failures)
    }
    return { post, postUrl: renderer.baseUrl + post.slug + '/' }
  }

  return limited !== undefined ? { post, limited } : { post }
}

/**
 * Patch-update an existing post. Slug is immutable (enforced at the Zod
 * boundary via PostPatchSchema.strict()). Render side effects follow
 * the matrix in the spec (decision #2, #21):
 *
 *   draft→draft      : DB only
 *   draft→published  : write files + index; set published_at=now
 *   published→published : re-render files + index; keep published_at, bump updated_at
 *   published→draft  : delete files; re-render index; clear published_at
 *
 * `translationOf`: a slug joins that post's group (adopting it into a
 * fresh group if needed), `null` leaves the current group, omitted keeps
 * membership. A group member always stores an explicit language, so
 * `language: null` on a member stores the blog default rather than NULL.
 *
 * Compensation mirrors createPost: on render failure the prior row (and
 * an adopted target) is restored via reverse UPDATEs and the original
 * render error bubbles. See spec's weakened invariant.
 */
export function updatePost(
  store: Store,
  renderer: MutationRenderer,
  blogId: string,
  slug: string,
  patch: PostPatchInput,
  opts?: PostWriteOptions,
): PostWriteResult {
  const parsed = PostPatchSchema.parse(patch)

  // Ensure blog exists (throws BLOG_NOT_FOUND)
  const blog = getBlogInternal(store, blogId)

  // Live facts: finish a pending fact render before anything else.
  drainFactRender(store, renderer, blogId)

  // Load prior row — throws POST_NOT_FOUND if missing
  const prior = getPost(store, blogId, slug)

  // Empty patch → no-op fast path
  const patchKeys = Object.keys(parsed)
  if (patchKeys.length === 0) {
    return prior.status === 'published'
      ? { post: prior, postUrl: renderer.baseUrl + prior.slug + '/' }
      : { post: prior }
  }

  // Group membership after this patch (see the function doc).
  const membership = parsed.translationOf
  let link: TranslationLink
  if (typeof membership === 'string') {
    link = resolveTranslationOf(store, blog, membership, prior.id, opts?.translationPolicy)
  } else if (membership === null) {
    link = NO_LINK
  } else {
    link = { group: prior.translationGroup ?? null, adopt: null }
  }

  // Language after this patch. Outside a group the existing rule holds
  // (`null` clears the override, omitted keeps the prior value). Inside a
  // group the value is always explicit: `null`/absent resolve to the
  // blog default.
  const languageTouched = 'language' in parsed
  const language: string | null =
    link.group !== null
      ? languageTouched
        ? (parsed.language ?? blog.language)
        : (prior.language ?? blog.language)
      : languageTouched
        ? (parsed.language ?? null)
        : (prior.language ?? null)

  // Live facts: a body that uses facts and has no excerpt of its own
  // stores none (rendering derives it). A body edit moves an excerpt that
  // was derived from the old body along with it: to none when the new body
  // uses facts, back to a stored auto-excerpt when it stops. An excerpt
  // the author wrote, and every post without facts, behave as before.
  let excerpt = 'excerpt' in parsed ? parsed.excerpt : prior.excerpt
  if (parsed.body !== undefined && !('excerpt' in parsed)) {
    const priorDerived = prior.excerpt === undefined && scanFacts(prior.body).length > 0
    const priorAuto = priorDerived || prior.excerpt === autoExcerpt(prior.body)
    const usesFacts = scanFacts(parsed.body).length > 0
    if (usesFacts && priorAuto) excerpt = undefined
    else if (!usesFacts && priorDerived) excerpt = autoExcerpt(parsed.body)
  }

  // Merge patched fields into prior row
  const merged = {
    title: parsed.title ?? prior.title,
    body: parsed.body ?? prior.body,
    excerpt,
    tags: parsed.tags ?? prior.tags,
    status: parsed.status ?? prior.status,
    seoTitle: 'seoTitle' in parsed ? parsed.seoTitle : prior.seoTitle,
    seoDescription: 'seoDescription' in parsed ? parsed.seoDescription : prior.seoDescription,
    author: 'author' in parsed ? parsed.author : prior.author,
    coverImage: 'coverImage' in parsed ? parsed.coverImage : prior.coverImage,
  }

  // Schedule after this patch. A time is only valid on a post that stays
  // a draft (rescheduling a live post means unpublishing it first, so it
  // never drops offline as a side effect); `null` cancels; publishing by
  // hand clears it.
  let publishAt: string | null = prior.publishAt ?? null
  if (typeof parsed.publishAt === 'string') {
    if (merged.status !== 'draft') {
      throw new SlopItError(
        'PUBLISH_AT_INVALID',
        prior.status === 'published' && parsed.status === undefined
          ? 'This post is already published. Set status "draft" in the same call to unpublish and reschedule it'
          : 'publishAt schedules a draft; it cannot be combined with status "published"',
        { slug, status: merged.status },
      )
    }
    publishAt = resolvePublishAt(parsed.publishAt)
  } else if (parsed.publishAt === null || merged.status === 'published') {
    publishAt = null
  }

  // Live facts: tokens only in the body, never in a heading or an address,
  // and every fact must exist once the post is (or stays) published, or
  // will publish unattended on a schedule.
  validatePostFacts(
    merged.body,
    {
      title: parsed.title,
      excerpt: parsed.excerpt,
      tags: parsed.tags,
      seoTitle: parsed.seoTitle,
      seoDescription: parsed.seoDescription,
      author: parsed.author,
      coverImage: parsed.coverImage,
    },
    merged.status === 'published' || publishAt !== null,
    blogFactNames(store, blogId),
  )

  // Determine published_at by transition (decision #21 preserves on pub→pub)
  const oldStatus = prior.status
  let newStatus = merged.status
  let publishedAt: string | null
  if (oldStatus === 'draft' && newStatus === 'published') {
    publishedAt = new Date().toISOString()
  } else if (oldStatus === 'published' && newStatus === 'draft') {
    publishedAt = null
  } else {
    publishedAt = prior.publishedAt
  }

  const writeSelf = store.db.prepare(
    `UPDATE posts
        SET title = ?, body = ?, excerpt = ?, tags = ?, status = ?,
            seo_title = ?, seo_description = ?, author = ?, cover_image = ?,
            language = ?, translation_group = ?, published_at = ?, publish_at = ?,
            updated_at = ?
      WHERE blog_id = ? AND slug = ?`,
  )

  // One transaction over both rows: adopt the target (if any), check the
  // group has no other post in this language, then write this post.
  const nowIso = new Date().toISOString()
  const tx = store.db.transaction(() => {
    // Publish limit: publishing a draft by hand, or setting a schedule,
    // is counted like a new post (this one left out). Over the pace, the
    // post stays a draft scheduled on the earliest day with room.
    const placed =
      (oldStatus === 'draft' && newStatus === 'published') || typeof parsed.publishAt === 'string'
        ? placeForWrite(store, blog, opts, newStatus === 'published' ? null : publishAt, prior.id)
        : null
    if (placed !== null) {
      newStatus = 'draft'
      publishedAt = null
      publishAt = placed.publishAt
    }
    adoptIntoGroup(store, blog, link)
    if (link.group !== null) assertLanguageFree(store, blogId, link.group, language!, prior.id)
    writeSelf.run(
      merged.title,
      merged.body,
      merged.excerpt ?? null,
      JSON.stringify(merged.tags),
      newStatus,
      merged.seoTitle ?? null,
      merged.seoDescription ?? null,
      merged.author ?? null,
      merged.coverImage ?? null,
      language,
      link.group,
      publishedAt,
      publishAt,
      nowIso,
      blogId,
      slug,
    )
    return placed?.limited
  })
  const limited = opts?.publishLimit !== undefined ? tx.immediate() : tx()

  // Hydrate the updated row
  const updated = getPost(store, blogId, slug)

  // Render side effects per matrix, with compensation
  const compensate = () => {
    store.db.transaction(() => {
      writeSelf.run(
        prior.title,
        prior.body,
        prior.excerpt ?? null,
        JSON.stringify(prior.tags),
        prior.status,
        prior.seoTitle ?? null,
        prior.seoDescription ?? null,
        prior.author ?? null,
        prior.coverImage ?? null,
        prior.language ?? null,
        prior.translationGroup ?? null,
        prior.publishedAt,
        prior.publishAt ?? null,
        prior.updatedAt,
        blogId,
        slug,
      )
      unadopt(store, link)
    })()
  }

  try {
    if (oldStatus === 'draft' && newStatus === 'draft') {
      // no file ops
    } else if (newStatus === 'published') {
      // renderPost emits per-post HTML + .md + per-blog manifests (Phase 2),
      // renderBlog refreshes the human-facing home pages, renderBlogPosts
      // the sibling pages (title/description/translations may have
      // changed). A language change can empty a language, so the stale
      // home is pruned last, after every write succeeded.
      renderer.renderPost(blogId, updated)
      renderer.renderBlog(blogId)
      renderer.renderBlogPosts(blogId)
      renderer.pruneLanguageHomes(blogId)
    } else if (oldStatus === 'published' && newStatus === 'draft') {
      // Published → draft. Ordering matters (reviewer P2 from Phase 2 review):
      //   1. renderBlog + renderManifests + renderBlogPosts run FIRST against
      //      the now-draft DB so the post is excluded from index, manifests
      //      and sibling "More from" lists. If any throws, the catch
      //      compensates DB back to 'published' and the per-post files are
      //      still on disk → consistent pre-call state.
      //   2. removePostFiles, deletePostMarkdown and pruneLanguageHomes run
      //      LAST. They're destructive; we cannot recover them from the
      //      catch, so we only reach them after the safe re-render side
      //      has succeeded.
      renderer.renderBlog(blogId)
      renderer.renderManifests(blogId)
      renderer.renderBlogPosts(blogId)
      renderer.removePostFiles(blogId, slug)
      renderer.deletePostMarkdown(blogId, slug)
      renderer.pruneLanguageHomes(blogId)
    }
  } catch (renderErr) {
    const failures: unknown[] = []
    let restored = false
    try {
      compensate()
      restored = true
    } catch (e) {
      failures.push(e)
    }
    // Put public output back in step with the rows: once the prior row is
    // back, a post that was published gets its prior page, .md and
    // manifests back and one that was a draft loses whatever the failed
    // publish wrote. Then the blog-level pages are re-derived. Every step
    // runs even if another fails.
    if (restored) {
      failures.push(
        ...attemptAll(
          prior.status === 'published'
            ? [() => renderer.renderPost(blogId, prior)]
            : [
                () => renderer.removePostFiles(blogId, slug),
                () => renderer.deletePostMarkdown(blogId, slug),
              ],
        ),
      )
    }
    failures.push(...rederiveBlogOutput(renderer, blogId))
    rethrowWithRecovery(renderErr, failures)
  }

  if (newStatus === 'published') {
    return { post: updated, postUrl: renderer.baseUrl + updated.slug + '/' }
  }
  return limited !== undefined ? { post: updated, limited } : { post: updated }
}

/**
 * Hard-delete a post (spec decision #3). DB-first, then render side
 * effects. Weakened invariant: on render failure the row is gone and
 * the blog index may be momentarily stale until the next successful
 * publish/delete re-renders it. File cleanup is ENOENT-tolerant.
 */
export function deletePost(
  store: Store,
  renderer: MutationRenderer,
  blogId: string,
  slug: string,
): { deleted: true } {
  getBlogInternal(store, blogId) // throws BLOG_NOT_FOUND
  drainFactRender(store, renderer, blogId) // live facts: a pending render goes first
  const prior = getPost(store, blogId, slug) // throws POST_NOT_FOUND

  // DB transaction: DELETE the row
  const tx = store.db.transaction(() => {
    store.db.prepare('DELETE FROM posts WHERE blog_id = ? AND slug = ?').run(blogId, slug)
  })
  tx()

  // After commit: re-render index (if post was published) + remove files.
  // `MutationRenderer` requires removePostFiles at the type level — no
  // optional chaining, no silent skip. Shipped createRenderer implements
  // it; custom renderers that reach this primitive must provide it too.
  // Same manifests-before-destructive-cleanup ordering as the updatePost
  // published→draft branch. Index refresh + manifest regen first; per-post
  // file removal and the language-home prune last.
  let renderErr: unknown = undefined
  if (prior.status === 'published') {
    try {
      renderer.renderBlog(blogId)
      renderer.renderManifests(blogId)
      renderer.renderBlogPosts(blogId)
    } catch (e) {
      renderErr = e
    }
  }
  // The row is gone, so a retry can never reach these: the post's files
  // and any language home it alone kept alive are removed whether or not
  // the re-render above succeeded, and every failure is reported.
  const failures = attemptAll([
    () => renderer.deletePostMarkdown(blogId, slug),
    () => renderer.removePostFiles(blogId, slug),
    () => renderer.pruneLanguageHomes(blogId),
  ])
  if (renderErr !== undefined) rethrowWithRecovery(renderErr, failures)
  if (failures.length > 0) rethrowWithRecovery(failures[0], failures.slice(1))

  return { deleted: true }
}
