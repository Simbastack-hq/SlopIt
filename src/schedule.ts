import { getBlogInternal } from './blogs.js'
import type { Store } from './db/store.js'
import { SlopItError } from './errors.js'
import { updatePost, type PostWriteOptions } from './posts.js'
import type { MutationRenderer } from './rendering/generator.js'
import type { Blog } from './schema/index.js'

export interface DuePublishResult {
  published: { blogId: string; slug: string }[]
  failed: { blogId: string; slug: string; error: string }[]
  /**
   * Due posts the host's publish limit pushed to a later day (a schedule
   * set before the limit, or one that lost its slot): still drafts, now
   * scheduled for `publishAt`. Empty when no `publishLimit` is passed.
   */
  rescheduled: { blogId: string; slug: string; publishAt: string }[]
}

/**
 * Publish every scheduled draft whose `publishAt` has passed. Hosts call
 * this on a timer (the hosted platform: once a minute). Each post goes
 * through updatePost's normal draft→published path, so rendering,
 * compensation and the host's renderer wrappers (search pings) behave
 * exactly as for a hand publish; that path also clears the schedule.
 *
 * With a `publishLimit`, a due post whose day is already at the limit is
 * moved to the earliest day with room (updatePost's limit path) and
 * reported in `rescheduled`, neither published nor failed. If no day
 * within MAX_SCHEDULE_DAYS has room (PUBLISH_LIMIT_FULL), the post keeps
 * its schedule and is reported in `failed`: it is retried on every run
 * and goes out as soon as a day opens, rather than being dropped.
 *
 * A post that fails to publish (a render error, a fact deleted since) has
 * its schedule cleared and stays a draft, so it isn't retried every
 * minute forever; the error is logged and returned for the host to report.
 */
export function publishDuePosts(
  store: Store,
  rendererFor: (blog: Blog) => MutationRenderer,
  opts?: PostWriteOptions & { now?: Date },
): DuePublishResult {
  const now = (opts?.now ?? new Date()).toISOString()
  const due = store.db
    .prepare(
      `SELECT blog_id, slug FROM posts
        WHERE status = 'draft' AND publish_at IS NOT NULL AND publish_at <= ?
        ORDER BY publish_at, rowid`,
    )
    .all(now) as { blog_id: string; slug: string }[]
  const result: DuePublishResult = { published: [], failed: [], rescheduled: [] }
  for (const { blog_id: blogId, slug } of due) {
    try {
      const blog = getBlogInternal(store, blogId)
      const { limited } = updatePost(
        store,
        rendererFor(blog),
        blogId,
        slug,
        { status: 'published' },
        opts,
      )
      if (limited !== undefined)
        result.rescheduled.push({ blogId, slug, publishAt: limited.publishAt })
      else result.published.push({ blogId, slug })
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      console.error(`[slopit] scheduled publish failed for ${blogId}/${slug}:`, e)
      const limitFull = e instanceof SlopItError && e.code === 'PUBLISH_LIMIT_FULL'
      if (!limitFull) {
        store.db
          .prepare('UPDATE posts SET publish_at = NULL WHERE blog_id = ? AND slug = ?')
          .run(blogId, slug)
      }
      result.failed.push({ blogId, slug, error })
    }
  }
  return result
}
