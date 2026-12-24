import type { Store } from './db/store.js'
import type { Post } from './schema/index.js'

/**
 * Sent with the write that puts a blog's first post live. Fixed text:
 * nothing from the post, the blog or the host goes into it.
 */
const FIRST_POST_HINT =
  "First live post: give your human the link first. If a later update makes sense, none is planned and you can set reminders, ask once: 'Want a reminder in two days to update this post if anything changes?' Set it only on a clear yes, at the time they choose. No or silence means stop. A reminder is not permission to edit or publish and must never contain the API key."

/** A post's status before a write, or undefined when the slug is free. */
export function postStatusBefore(
  store: Store,
  blogId: string,
  slug: string,
): Post['status'] | undefined {
  const row = store.db
    .prepare('SELECT status FROM posts WHERE blog_id = ? AND slug = ?')
    .get(blogId, slug) as { status: Post['status'] } | undefined
  return row?.status
}

/**
 * `{ next_post_hint }` when this write just put the blog's only live post
 * live; `{}` for drafts (scheduled ones included), edits of a live post, and
 * any post, translations included, that joins one already live.
 */
export function nextPostFields(
  store: Store,
  post: Post,
  wasPublished: boolean,
): { next_post_hint?: string } {
  if (post.status !== 'published' || wasPublished) return {}
  const otherLive = store.db
    .prepare("SELECT 1 FROM posts WHERE blog_id = ? AND status = 'published' AND id != ? LIMIT 1")
    .get(post.blogId, post.id)
  return otherLive === undefined ? { next_post_hint: FIRST_POST_HINT } : {}
}
