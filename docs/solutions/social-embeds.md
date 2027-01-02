---
title: Instagram and TikTok posts — a link first, the embed only on request
tags: [rendering, privacy, embeds, themes]
severity: p2
date: 2027-01-02
applies-to: [core, platform, self-hosted]
---

## Rule

A paragraph holding nothing but an Instagram or TikTok post URL renders as a card with a plain link to the original. On post pages a small inline script adds a button and shortens the link's text to "Open original". Pressing the button puts the site's iframe under the button and link, which stay where they are. The button then says "Hide post": it removes the iframe, and another press loads it again. No request goes to either site before the first press. Like the YouTube player, the card is rebuilt from validated parts, never from author HTML.

Descriptions derived from the body (home page excerpts, meta tags, JSON-LD, "More from this blog") are shown without a card's URL. An excerpt or description the author wrote, a URL inside a sentence, and the bodies of `<slug>.md` and the feed keep it as written.

The stored excerpt, which the API returns, keeps the URL too. `shownExcerpt` drops it only when a page is written, and only from an excerpt that equals `autoExcerpt(body)`.

## Why

- **`loading="lazy"` is not consent.** It loads on scroll, and browsers ignore it when JavaScript is off. An iframe inside a closed `<details>` has the same hole. So the iframe must not be in the HTML at all.
- **The script lives in the generator, not in `renderMarkdown`.** Hosts also call `renderMarkdown` for review and docs pages. There the card is only a link, so those pages can't contact anyone.
- **The link's text is the address, in `renderMarkdown`'s own output.** A host may compare a page's text with `renderMarkdown(body)`. The translated labels exist only in the script, so the two still match.
- **No lookups.** Short and share links would need a server request to resolve, so they stay links.
- **No referrer.** The link and the iframe both withhold it. This is the opposite of YouTube, whose player needs one.
- **Stored excerpts keep the URL.** An excerpt counts as automatic when it equals `autoExcerpt(body)`; nothing else records who wrote it. Without the URL, "Mango lassi for two." above a Reel is also what a cook would type, and adding a live fact then erased the cook's own words. So never store, or compare with, the shortened text.
- **The excerpt is shortened where it is printed, not in `materializePost`.** An approved interactive tool shows only while the rendered post equals the stored one, excerpt included.
- **No site's embed script.** `embed.js` would run on the blog's own page. The cost is a fixed frame size: a long Instagram post scrolls inside it.

## For hosts

If blog pages have a `frame-src` policy, add only these paths for the cards, not the whole domains:

- `https://www.instagram.com/p/`
- `https://www.instagram.com/reel/` (a `/reels/` URL is framed as `/reel/`)
- `https://www.tiktok.com/player/v1/`

Without them the browser blocks the frame. We can't tell when a frame is blocked or the post is gone, and the site may show nothing, so the button (to hide it or try again) and the link always stay above it.

A host that prints `post.excerpt` itself (an email, say) gets the URL with it. So does the blog after a body-only edit without live facts: the old excerpt stays and no longer matches the body. Setting `excerpt` on the post replaces it.

## Example / proof

- Code: `src/rendering/social.ts`, called from `markdown.ts` (card, `withoutSocialPosts`) and `generator.ts` (script); `shownExcerpt` in `excerpt.ts`
- CSS: `.social-post` in `src/themes/minimal/style.css`
- Tests: `tests/rendering.test.ts` → "Instagram and TikTok posts"; `tests/facts.test.ts` → "adding a fact clears an automatic excerpt"
- Agent contract: "Posts with an Instagram or TikTok post" in `src/skill.ts`
