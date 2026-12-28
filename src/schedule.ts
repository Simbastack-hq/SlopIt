import { getBlogInternal } from './blogs.js'
import type { Store } from './db/store.js'
import { SlopItError } from './errors.js'
import { publishScheduledPost, ScheduleChangedError, type PostWriteOptions } from './posts.js'
import type { MutationRenderer } from './rendering/generator.js'
import type { Blog } from './schema/index.js'

export interface DuePublishResult {
  published: { blogId: string; slug: string }[]
  failed: { blogId: string; slug: string; error: string }[]
  /**
   * Due posts the host's publish limit held back (a schedule set before
   * the limit, or one that lost its slot): still drafts, scheduled for
   * `publishAt`. Usually a later day with room. With `retryAfterDays`, no
   * day within MAX_SCHEDULE_DAYS had room: the post keeps its schedule
   * and every run retries it. Empty when no `publishLimit` is passed.
   */
  rescheduled: { blogId: string; slug: string; publishAt: string; retryAfterDays?: number }[]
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
 * its schedule and is reported in `rescheduled` with `retryAfterDays`:
 * every run retries it, and it goes out as soon as a day opens.
 *
 * A post that fails to publish (a render error, a fact deleted since) has
 * its schedule cleared and stays a draft, so it isn't retried every
 * minute forever; the error is logged and returned for the host to report.
 *
 * Only the post and time that were due are published or cleared. A post
 * rescheduled, cancelled or replaced under its slug during the run is left
 * as it is and not reported: a later run publishes it if it is due then.
 */
export function publishDuePosts(
  store: Store,
  rendererFor: (blog: Blog) => MutationRenderer,
  opts?: PostWriteOptions & { now?: Date },
): DuePublishResult {
  const now = (opts?.now ?? new Date()).toISOString()
  const due = store.db
    .prepare(
      `SELECT id, blog_id, slug, publish_at FROM posts
        WHERE status = 'draft' AND publish_at IS NOT NULL AND publish_at <= ?
        ORDER BY publish_at, rowid`,
    )
    .all(now) as { id: string; blog_id: string; slug: string; publish_at: string }[]
  const result: DuePublishResult = { published: [], failed: [], rescheduled: [] }
  for (const { id: postId, blog_id: blogId, slug, publish_at: publishAt } of due) {
    try {
      const blog = getBlogInternal(store, blogId)
      const { limited } = publishScheduledPost(
        store,
        rendererFor(blog),
        blogId,
        slug,
        { postId, publishAt },
        opts,
      )
      if (limited !== undefined)
        result.rescheduled.push({ blogId, slug, publishAt: limited.publishAt })
      else result.published.push({ blogId, slug })
    } catch (e) {
      if (e instanceof ScheduleChangedError) continue
      // No free day within the horizon: not a failure. The post keeps its
      // schedule (nothing was written) and the next run tries again.
      if (e instanceof SlopItError && e.code === 'PUBLISH_LIMIT_FULL') {
        const retryAfterDays = e.details.retryAfterDays as number
        result.rescheduled.push({ blogId, slug, publishAt, retryAfterDays })
        continue
      }
      const error = e instanceof Error ? e.message : String(e)
      console.error(`[slopit] scheduled publish failed for ${blogId}/${slug}:`, e)
      store.db
        .prepare('UPDATE posts SET publish_at = NULL WHERE id = ? AND publish_at = ?')
        .run(postId, publishAt)
      result.failed.push({ blogId, slug, error })
    }
  }
  return result
}
