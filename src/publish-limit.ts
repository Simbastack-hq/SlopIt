import type { Store } from './db/store.js'
import { SlopItError } from './errors.js'
import type { Blog } from './schema/index.js'

/**
 * Host-supplied publishing pace. null = no limit for this blog. Core does
 * not know why a host limits a blog (the hosted platform: by plan); it
 * only knows the numbers. Over the limit a post is scheduled for the
 * earliest day with room, never rejected (docs/solutions/publish-limit-and-indexable.md).
 */
export type PublishLimit = (blog: Blog) => PublishLimitRule | null

/** One blog's pace, as the host's `publishLimit` returns it. */
export interface PublishLimitRule {
  perDay: number
  perWeek: number
  /** One sentence appended (after a space) to `limited.reason` and the PUBLISH_LIMIT_FULL message. No newlines. */
  note?: string
  /** Extra keys spread into `limited` and the PUBLISH_LIMIT_FULL `details`. Core's own keys win on a clash. */
  fields?: Record<string, unknown>
}

/** What a write returns when the limit moved its post to a later time. */
export interface PublishLimited {
  perDay: number
  perWeek: number
  /** ISO 8601: when the post now goes live, by itself. */
  publishAt: string
  /** One sentence for the agent to relay to its human (plus the host's `note`, if any). */
  reason: string
  /** Host `fields`, if any. */
  [key: string]: unknown
}

/** Core's keys in `limited` and PUBLISH_LIMIT_FULL `details`. A host field with one of these names is dropped from both. */
const CORE_KEYS = new Set(['perDay', 'perWeek', 'publishAt', 'reason', 'retryAfterDays'])

/** Core's keys first and always kept, then the host's non-reserved fields. */
const withHostFields = <T extends object>(core: T, fields: Record<string, unknown> | undefined) =>
  fields === undefined
    ? core
    : {
        ...core,
        ...Object.fromEntries(Object.entries(fields).filter(([k]) => !CORE_KEYS.has(k))),
      }

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false
  const proto = Object.getPrototypeOf(v) as unknown
  return proto === Object.prototype || proto === null
}

const DAY_MS = 86_400_000

const dayOf = (ms: number): number => Math.floor(ms / DAY_MS)

/**
 * Where a post that wants to go live at `wantMs` actually lands under the
 * blog's limit. Returns null when there is no limit or the wanted day has
 * room (the write proceeds unchanged), else the later time it moves to.
 * Throws PUBLISH_LIMIT_FULL when no day up to `maxMs` has room.
 *
 * Counted unit: every post of the blog's owner (all blogs sharing its
 * non-null email; null email: this blog), each counted on the UTC day it
 * goes live: published_at for published posts, publish_at for scheduled
 * drafts. `selfId` is left out (a post being rescheduled or published).
 * A day D has room when count(D) < perDay and every 7-day window that
 * contains D has a count < perWeek. The new time keeps the wanted time
 * of day, so posts pushed forward spread out rather than bunch at midnight.
 *
 * Must run inside the write's transaction, so the count and the write
 * that takes the slot are one step.
 *
 * @internal
 */
export function placeUnderLimit(
  store: Store,
  blog: Blog,
  limitFn: PublishLimit | undefined,
  wantMs: number,
  maxMs: number,
  selfId: string | null,
): { publishAt: string; limited: PublishLimited } | null {
  const limit = limitFn?.(blog) ?? null
  if (limit === null) return null
  const { perDay, perWeek, note, fields } = limit
  if (!Number.isInteger(perDay) || !Number.isInteger(perWeek) || perDay < 1 || perWeek < 1) {
    throw new Error(
      `publishLimit returned ${JSON.stringify(limit)}; perDay and perWeek must be integers >= 1`,
    )
  }
  if (
    note !== undefined &&
    (typeof note !== 'string' || note.trim() === '' || /[\r\n]/.test(note))
  ) {
    throw new Error(
      `publishLimit returned note ${JSON.stringify(note)}; it must be a non-empty string with no newlines`,
    )
  }
  if (fields !== undefined && !isPlainObject(fields)) {
    throw new Error(`publishLimit returned fields ${String(fields)}; it must be a plain object`)
  }
  const withNote = (text: string) => (note === undefined ? text : `${text} ${note}`)

  const wantDay = dayOf(wantMs)
  const fromIso = new Date((wantDay - 6) * DAY_MS).toISOString().slice(0, 10)
  const rows = store.db
    .prepare(
      `SELECT day, COUNT(*) AS n FROM (
         SELECT CASE WHEN p.status = 'published' THEN substr(p.published_at, 1, 10)
                     ELSE substr(p.publish_at, 1, 10) END AS day
           FROM posts p JOIN blogs b ON b.id = p.blog_id
          WHERE (b.id = @blogId OR b.email = (SELECT email FROM blogs WHERE id = @blogId))
            AND p.id IS NOT @selfId
            AND (p.status = 'published' OR p.publish_at IS NOT NULL)
       ) WHERE day >= @fromIso GROUP BY day`,
    )
    .all({ blogId: blog.id, selfId, fromIso }) as { day: string; n: number }[]

  const counts = new Map<number, number>()
  for (const r of rows) {
    const d = dayOf(Date.parse(r.day + 'T00:00:00Z'))
    counts.set(d, r.n)
  }
  const count = (d: number) => counts.get(d) ?? 0
  const window = (start: number) => {
    let n = 0
    for (let d = start; d < start + 7; d++) n += count(d)
    return n
  }
  const hasRoom = (d: number) => {
    if (count(d) >= perDay) return false
    for (let start = d - 6; start <= d; start++) if (window(start) >= perWeek) return false
    return true
  }

  if (hasRoom(wantDay)) return null

  // Past the last day holding a post (+7, so no window reaches back into
  // it) every day has room, so this always ends.
  let day = wantDay + 1
  while (!hasRoom(day)) day++
  const at = wantMs + (day - wantDay) * DAY_MS
  if (at > maxMs) {
    const retryAfterDays = Math.ceil((at - maxMs) / DAY_MS)
    throw new SlopItError(
      'PUBLISH_LIMIT_FULL',
      withNote(
        `This blog publishes up to ${perDay} posts a day and ${perWeek} a week, and every day it can schedule into is full. Try again in ${retryAfterDays} days, or delete a scheduled post to free a slot.`,
      ),
      withHostFields({ perDay, perWeek, retryAfterDays }, fields),
    )
  }
  const publishAt = new Date(at).toISOString()
  return {
    publishAt,
    limited: withHostFields(
      {
        perDay,
        perWeek,
        publishAt,
        reason: withNote(
          `This blog publishes up to ${perDay} posts a day and ${perWeek} a week, so this post is scheduled for ${publishAt}. It goes live by itself then; nothing else to do.`,
        ),
      },
      fields,
    ),
  }
}
