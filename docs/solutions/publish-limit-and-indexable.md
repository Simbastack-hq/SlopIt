---
title: Host hooks for publishing pace (publishLimit) and search visibility (indexable)
tags: [posts, scheduling, rendering, seo, open-core, hooks]
severity: p2
date: 2026-12-02
applies-to: [core, platform]
---

## Why

On a shared domain, a few accounts publishing 30–60 posts a day look like scaled content abuse to Google and can hurt every blog on the domain. The host needs to slow those accounts down and keep new or abusive blogs out of search. Core only offers two generic, opt-in hooks; it never knows about plans. A self-hoster who passes neither sees no change (tests prove byte-identical output).

## `publishLimit` (PostWriteOptions, ApiRouterConfig, McpServerConfig, SignupConfig)

```ts
type PublishLimit = (blog: Blog) => PublishLimitRule | null
interface PublishLimitRule {
  perDay: number
  perWeek: number
  note?: string // one sentence, no newlines
  fields?: Record<string, unknown> // plain object
}
```

Passed everywhere `translationPolicy` is, plus `publishDuePosts(store, rendererFor, { publishLimit })` and the signup's first post.

- **Counted unit:** every post of the blog's owner, i.e. all blogs sharing its non-null `email` (null email: just this blog). A translation is a post.
- **Day** is the UTC day the post goes live: `published_at` for published posts, `publish_at` for scheduled drafts. **Week** is any 7 consecutive UTC days. A day has room when its count is under `perDay` and every 7-day window containing it is under `perWeek`.
- **Applies to** any write that makes a post live or schedules it: create (published or with `publishAt`), patch draft→published, patch setting `publishAt`, and `publishDuePosts`. Editing a live post or saving a plain draft is never counted.
- **Over the limit, never rejected:** the post is stored as a scheduled draft on the earliest day with room, at the wanted time of day (now, or the caller's `publishAt`), never earlier than what the caller asked. The result carries `limited: { perDay, perWeek, publishAt, reason }` (REST body, MCP `structuredContent`, signup response) and no `post_url`. `reason` is one sentence for the agent to relay.
- **No day within `MAX_SCHEDULE_DAYS`:** `PUBLISH_LIMIT_FULL` (429), `details: { perDay, perWeek, retryAfterDays }`. Nothing is written.
- **`publishDuePosts`:** a due post whose day is now full (schedules made before the limit existed) is moved to the next day with room and reported in `rescheduled`, not published and not failed. When several due posts overflow one day, which of them move is not ordered by schedule time. If no day within the horizon has room, that is not a failure either: the due post keeps its schedule, is reported in `rescheduled` with `retryAfterDays`, and every run retries it until a day opens. Only real failures (render error, missing fact) go to `failed` and clear the schedule.
- **Concurrency:** the count and the write share one `BEGIN IMMEDIATE` transaction (only when a limit is passed), so neither two requests in one process nor two processes on one SQLite file can both take the last slot.
- **Host extras (optional):** `note` is appended to `limited.reason` and to the `PUBLISH_LIMIT_FULL` message, joined by one space. `fields` are spread into `limited` and into the `PUBLISH_LIMIT_FULL` `details`, after core's keys; a host key that clashes with a core key (`perDay`, `perWeek`, `publishAt`, `reason`, `retryAfterDays`) is dropped. The hosted platform uses them for an upgrade sentence and an `upgrade: { plan, url, why }` object; core never knows what they mean. Without extras, output is byte-identical to before they existed (tested).
- A limit with `perDay` or `perWeek` below 1, a `note` that is empty or has a newline, or `fields` that is not a plain object is a host bug: it throws a plain Error, even when the post fits.
- A host that passes `publishLimit` must also run `publishDuePosts` on a timer, or limited posts never go live.

## `indexable` (RendererConfig)

```ts
indexable?: (blogId: string) => boolean // default: indexable
```

When it returns false, every render of that blog:

- adds `<meta name="robots" content="noindex" />` before `</head>` of every HTML page core writes (post pages, the root home, `lang/<tag>/` homes). It is added before `postprocessHtml` runs, so the host's hook sees it.
- writes `sitemap.xml` as a valid empty `<urlset>`,
- drops the `Sitemap:` line from `robots.txt`. It keeps `Allow: /`: a `Disallow` would stop crawlers from ever seeing the noindex, and already-indexed pages would stay in the index.
- leaves feeds, `.md` and `llms.txt` alone.

It is read at render time. To flip a blog, the host re-renders it: `renderPost` per published post (or `renderBlogPosts`), `renderBlog`, `renderManifests`. Core writes no 404 page; a host that serves its own (platform) adds the meta there itself.
