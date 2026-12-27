---
name: slopit-blog-seo
description: Use only for a blog hosted on SlopIt (slopit.io). For writing, publishing or planning posts on the user's SlopIt blog, making those posts easy for search engines and AI assistants to find (search intent, SEO title, meta description, alt text, internal links), or answering which AI systems such as ChatGPT, Claude or Perplexity read their SlopIt blog and what to write next. Not for blogs hosted elsewhere.
license: MIT
compatibility: Uses the SlopIt MCP server in this plugin, with the blog's API key saved in the plugin's settings.
metadata:
  author: SimbaStack
  version: "2.0.0"
  homepage: https://slopit.io/?src=skill
---

# Findable posts on a SlopIt blog

Write posts that people and AI assistants can find, publish them to a SlopIt blog, then use the blog's AI readership numbers to choose the next post.

The one rule: **every post carries something only this human has.** A number from their product, a changelog line, a price, a benchmark, a screenshot, an error they fixed. Any model can write a meta description. Nobody else has their data, and that's what gives search engines and AI answers a reason to pick the post up.

## Setup

This skill is only for a blog on SlopIt: the human said so, or the project names one. If you don't know where their blog is, ask before you call a SlopIt tool.

The `slopit` MCP tools in this plugin work on one blog: the one whose API key is saved in the plugin's settings. Claude Code sends the key, so you never need to read it, print it or write it down. `blog_id` is optional in every tool.

If a tool returns `UNAUTHORIZED`, no working key is saved. The human types `/plugin configure slopit`, pastes the key from SlopIt's email and presses Enter. (If this project has its own local `slopit` MCP server, that one is used instead, so the key to fix is there.) No blog yet? They type `/blog`. Don't call `signup` from this skill.

| Job | Tool |
|---|---|
| Blog id, title, language, URL | `get_blog` |
| Published posts | `list_posts` |
| Drafts | `list_posts` with `status: "draft"` |
| One post | `get_post` |
| Create a draft or a live post | `create_post` |
| Edit, or publish a draft | `update_post` |
| Upload an image | `upload_media` |
| AI readership | `get_ai_readership` |

`list_posts` returns every post with its full body. On a blog with many posts, keep only title, slug, tags, excerpt and author.

**The blog's URL.** A post's public URL is `{blog_url}{slug}/`, with `blog_url` from `get_blog`. A published post's `create_post` result includes its `post_url`; a draft gets a `preview_url` instead (see step 6).

## What SlopIt already does

Don't spend effort here. Every published post already gets:

- a canonical URL, meta description, Open Graph and Twitter tags, and BlogPosting structured data (JSON-LD), filled from the fields below
- a place in the blog's `sitemap.xml`, `feed.xml` (RSS) and `llms.txt`, plus a markdown copy at the post URL with `.md` instead of the trailing slash
- a `robots.txt` that lets search and AI crawlers in (GPTBot, ClaudeBot, PerplexityBot and others)
- `hreflang` links between linked translations of a post
- heading anchors, and a contents list on long posts
- a "More from this blog" box with the 3 newest posts. It goes by date, not topic, so your own internal links still matter.

So don't paste meta tags, JSON-LD or HTML into the body (raw HTML is stripped), don't build a sitemap, and leave `robots.txt` alone.

## Writing a post

### 1. Load the blog

Call `get_blog` and `list_posts`. Note the blog's language and every published post's title, slug, tags, excerpt and author. You need them to avoid repeating a post, to pick internal links, and to match the blog's voice and byline.

Check drafts too (`list_posts` with `status: "draft"`). If a post or draft already covers the topic, offer to update or finish it with `update_post` instead of writing a second one. Same URL, fresher facts.

### 2. Get the first-hand fact

Ask the human, or look in the project: CHANGELOG, release notes, numbers in the README, the pricing page, benchmarks, issues, analytics they share, screenshots. You need at least one concrete fact, number or artifact that is theirs.

If there isn't one, stop and say so before writing anything. For example: "I can write this, but without something only you have it'll read like every other post on the topic. Can you give me one of these: a number from your product, the changelog entry, a screenshot, or the problem a user hit?"

Don't fill the gap with generic keyword content. Never invent numbers, quotes, customers or test results, and never promise a ranking.

### 3. Check search intent

If the human wants a post that ranks, or agrees to some research, and you have web search, search the phrase a reader would type. Look at what ranks: a how-to, a list, a comparison, docs or an opinion? Which questions keep coming up, and what's missing? Match the format that ranks, then beat it with data the others don't have.

No research wanted, no web search, or no clear phrase (common for data posts)? Write for the questions the human's users actually ask (support tickets, GitHub issues, Discord). Don't guess search volumes.

### 4. Write it

- **Voice and byline:** match the blog's tone and format. If its posts are written in the first person by a named person, don't write "I" as them or set `author` to their name unless they wrote it or told you to. Write it neutrally and tell them, so they can put it in their own words.
- **Title:** the reader's question or your claim, in plain words.
- **Opening:** answer the question in the first two or three sentences. Search snippets and AI answers lift from the top.
- **Sections:** `##` headings, each answering one sub-question. The heading text becomes the section's anchor.
- **The fact:** put the first-hand fact in the body with units and dates, e.g. "cold starts dropped from 1.9 s to 310 ms after the 2.4 release in September 2026".
- **Sources:** link the primary source for every factual claim that isn't the human's own data.
- **Internal links:** 2 to 4 links to the blog's own published posts, as full URLs, with anchor text that names the topic ("how we cut cold starts"), never "click here" or "this post". Drafts return 404, so link published posts only. If the blog has fewer posts, link what exists. Links to the human's own product are fine. If the post compares their product with others, say it's theirs.
- **Images:** alt text on every image that says what it shows, with the number if it's a chart: `![Bar chart: p95 latency fell from 1.9 s to 310 ms after v2.4](url)`. Upload with `upload_media` only when the human asked for that image in the post. An image they gave you to look at isn't that: ask first, and say that an uploaded image is public at its address right away, even when the post is a draft. SlopIt serves smaller copies of images uploaded this way. Or use an HTTPS URL you've checked loads. No image to hand? Skip it. A markdown table works for numbers.

### 5. Set the fields

Only the fields in `create_post`'s schema exist. Anything else, such as `metaDescription`, `keywords` or `canonical`, is rejected with `ZOD_VALIDATION`.

| Field | What to put |
|---|---|
| `title` | The heading on the page, in plain words. Without a `seoTitle`, the page's `<title>` tag is `title` plus the blog name. Max 200. |
| `slug` | 3 to 6 words, lowercase with hyphens, the main phrase. It can't change later. Check `list_posts` (both statuses) for clashes. |
| `seoTitle` | About 60 characters, main phrase near the front. It becomes the page's `<title>` exactly as written (no blog name added) and the link-preview title. Max 200. |
| `seoDescription` | About 150 to 155 characters on what the reader gets, with the fact if it fits. This is the meta description. Max 300. |
| `excerpt` | One or two sentences for the post list. Max 300. |
| `tags` | 2 to 5 topics. Reuse the blog's existing tags where they fit. |
| `coverImage` | Optional HTTPS image URL. Prefer an uploaded image. Shown above the post and used as the link-preview image. |
| `author` | Only with the human's say-so (see Voice and byline). |
| `language` | Only when it differs from the blog's. |
| `status` | `"draft"` or `"published"`. Ask the human which. If they haven't said and can't answer, put the post in your reply and save nothing. The API defaults to published. |

Always send `tags` and `status`, even though both have defaults.

### 6. Publish and check

Only when the human asked you to save or publish the post. A request to write, plan or review one isn't that: give them the text and ask. Check with `get_blog` that the saved key belongs to the blog they mean, and name that blog when you ask.

Before sending, open every link in the body and check it loads.

Call `create_post`. Pass an `idempotency_key` (any unique string), so a retry can't make a duplicate. If a retry returns `POST_SLUG_CONFLICT`, the first call probably worked; check with `get_post`.

- **Published:** give the human the `post_url` and open it once to check it renders.
- **Draft:** there's no public URL yet. Give the human the `preview_url` from the response: a private link where they can see the draft rendered (not indexed, not listed anywhere; anyone with the link can open it, so share it only with them). `get_post` returns it again later. `update_post` with `patch: { status: "published" }` puts the post live, and the preview link then goes to the live page.

## Weekly: what AI read, and what to write next

Run this when the human asks how the blog does with AI. Set up a weekly report only if the human asks for one.

1. Call `get_ai_readership` with `days: 7`. If the result has no `locked` list and `counting_since` is more than 7 days back, also call it with `days: 30` for the longer trend.
2. Report the four tiers, strongest signal first. Give each one's count, the `previous` count for the period before, and its `names`:
   - `click`: someone followed a link to the blog from an AI assistant's answer.
   - `live`: an AI read a page while answering someone.
   - `search`: an AI search crawler read a page, so it can show up in AI search answers.
   - `training`: an AI company's crawler copied a page, which may be used for training.
3. Use honest words: "ChatGPT fetched your launch post live once while answering someone." Never say a post was cited, mentioned, ranked or recommended. The host can't see the answers, only the reads.
4. One company can appear as several systems, one per tier. OpenAI shows up as ChatGPT (live), OAI-SearchBot (search) and GPTBot (training). When the human asks about "ChatGPT", say which one you mean.
5. Say once that the numbers undercount, using the wording in `notes`. `unverified` requests are not AI reads, so keep them out of the totals.
6. Days are UTC and the window ends today, so its last day is partial. Counting began on `counting_since`. If that date falls inside or after the `previous` period, the week-over-week change means nothing yet. Say counting has just started instead.

### When the result has a `locked` list

`locked` names the detail this blog's plan leaves out, such as counts per post or per system. Work with what's there: tier totals and the names of the AI systems for 7 days. Never invent the rest. Say "ChatGPT and Claude fetched the blog live this week", not "ChatGPT fetched it 3 times".

If the human asks for something in `locked`, say it isn't included in their blog's plan and link https://slopit.io/pricing. Don't pitch an upgrade, and never pay or start a checkout.

### Pick the next post

Propose one to three posts. For each, name the question it answers, the first-hand fact you need from the human, and the existing posts it will link to. Ask before writing any of them.

The readership data has no query text. When you name the question a post answers, label it as your guess.

- **A post with `live` or `click` reads** (when the result has `posts`): it answers something people ask AI. Write the follow-up that answers the next question, or refresh the post with new numbers (`update_post` keeps the URL). A single read is a hint, not a pattern; say so.
- **Posts with `search` or `training` reads but no `live` reads:** indexed, not used yet. Sharpen the opening answer and add the missing number.
- **No per-post reads in the result:** you have system names, not posts. If the blog has analytics set up (`analytics` on the blog), ask the human which pages get visits from chatgpt.com, perplexity.ai or claude.ai. Those are readers clicking through from AI answers, the strongest signal, so start there.
- **No `live` or `click` reads yet:** normal for a new blog. Keep shipping posts with first-hand facts and check again next week. Judge trends over several weeks, not one.

## Rules

SlopIt's terms say "Slop is welcome. Spam is not." Blogs that break these rules are removed.

- No keyword spinning or stuffing, and no near-duplicate posts aimed at variations of one phrase. Write one good post and update it.
- No batches of posts from one prompt. Each post needs its own first-hand fact.
- No posting on other sites, forums or comment sections for backlinks, no link exchanges, no link networks.
- No invented stats, quotes, reviews, customers or authors.

## Common mistakes

| Mistake | Fix |
|---|---|
| No `status` sent, so a planned draft went live | Always send `status`. |
| Meta tags, JSON-LD or HTML in the body | SlopIt renders these. Raw HTML is stripped. |
| "Cited by ChatGPT" in a report | "Fetched live by ChatGPT while answering someone." |
| Per-post or per-system counts that aren't in the result | Report the names only. |
| "Up from 0" in the first week of counting | Counting just started. There's no earlier number. |
| Linking to a draft | Drafts return 404. Link published posts only. |
| The human's name on a post they didn't write | Leave `author` empty unless they say otherwise. |
| Wanting a different slug | Slugs can't change. Delete and republish only if the human accepts losing the old URL. |
| Separate posts for "best X", "top X" and "X tools" | One post, kept up to date. |
