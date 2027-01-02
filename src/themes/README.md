# Themes — Design Principles

Core ships one built-in theme, `minimal`. More (`classic`, `zine`, etc.) are planned as separate follow-up features. Each will land as a new folder under `src/themes/` with its own `post.html`, `index.html`, `style.css` and `favicon.svg`. Until then, the rules here apply to `minimal` — and to any theme added later.

## What a post page shows (v1)

```
Title
Date
Languages (only when the post has translations: the other languages' names, linked; from four languages on, a globe menu in the masthead instead)
Cover image (only when the post has one)
Body (rendered markdown), with a contents rail beside it on long posts
Static tool view (only when the host supplies an approved interactive attachment)
Live facts note (only when the post shows live facts)
Tags
More from this blog (the 3 newest other posts in this language: title + description, clamped to two lines)
Powered by SlopIt footer link
```

**That's it.** Nothing else on the post page.

"More from this blog" is the one piece of chrome that earned its place: readers mostly land on old posts from search, and three fresh links keep them on the blog and give every new post inbound links the moment it's published. It is fixed at three, blog-level (not author-level), zero JavaScript, and disappears entirely on a one-post blog. Because it embeds blog-wide state, every post page is re-rendered whenever the blog's published set changes (`Renderer.renderBlogPosts`). Spec: `docs/superpowers/specs/2026-09-02-related-posts-design.md`.

The contents rail is the second: on a post with at least three `##` sections and about 1,000 words, the sections are listed in the margin beside the column, on screens 1240px and wider. Every `##`–`######` heading gets an id slugged from its text, so sections are linkable on every post, rail or not. The rail is one of three places a theme ships JavaScript: an inline module script, only on pages that have a rail, that marks the section being read and moves the marker. Without it the rail is a list of working links. Spec: `docs/superpowers/specs/2026-10-08-contents-rail-design.md`.

The language menu is the second: on a page in four or more languages (a post's translation group, or a blog's language homes), the row of language names would wrap onto several lines above the post, so the masthead gets a globe and the current language's code instead, opening the same names as a list. It is a `<details>`, so it opens and its links work without JavaScript; a few inline lines, only on pages that have the menu, close it on Escape, a click outside, or tabbing past it. Two or three languages keep the row.

An Instagram or TikTok card is the third: a few inline lines, only on pages that have a card, add the button that loads or hides the post and shorten the link's text to "Open original". Without them the card is a link showing the original's address. A theme styles `.social-post`, its `a` and `button`, and the `iframe` that loads under them. Why it needs a script: `docs/solutions/social-embeds.md`.

The static tool view is content, not chrome. The renderer appends it to `{{{postBody}}}` as `<section class="tool-fallback">`, so a theme needs no new placeholder, only wrapping for long labels and ids and room for its table on a phone. It has no JavaScript and stays out of the contents rail, so it never adds a script to a page. Contract: `docs/interactive.md`.

Explicitly *not* shipped in v1:

- Author avatars (we don't even store avatar URLs)
- Category badges (tags already cover this)
- Share / bookmark / copy-link icons
- "X min read" estimates
- Editorial team branding
- Styled pull-quotes or drop caps
- Tag-based "related" scoring, newsletter sign-ups, popovers
- Comment sections
- Any other JavaScript for interactivity
- Redirecting a post page to another language (search engines route by `hreflang`; a consumer may negotiate on the home page only)
- Guessing a reader's language from their IP address

The content *is* the product. The template just makes it readable.

## What a post page actually needs

- Good typography (clear heading hierarchy, sensible line-height, a sane max-width around 680–720px)
- Responsive (mobile-first; no horizontal scroll)
- Fast (zero JavaScript, no external fonts required, inlined or adjacent CSS)
- Accessible (semantic HTML, alt text honored, ARIA where it costs nothing)

Think "a GitHub README rendered as a webpage" — not "a Medium article."

## Blog-level pages

A blog's index (`/` on the subdomain, or `/b/:id/` on the path-based route) is a simple reverse-chronological list of posts. Each row has the date, the title (the link) and the excerpt (if present), plus a thumbnail at the row's end when the post's share image (cover → first YouTube video → first body image, `resolveShareImages`) is one of the blog's own uploads with smaller copies. The title's link covers the whole row, so the thumbnail and excerpt open the post too: a reader who never hovers can still tell a row is clickable. Same typography, same constraints. Every other row is text only, with no placeholder: a remote image, a video's thumbnail or an upload without copies would load in full to fill a small box.

A blog that publishes in more than one language gets one such home page per language: `/` for its root language and `/lang/<tag>/` for every other (`/lang/de/`, `/lang/pt-br/`), each listing only that language's posts in that language's chrome, plus a language row under the masthead (the masthead language menu from four languages on). `/lang/` is a reserved directory (the post slug `lang` is refused) so post URLs and language homes never collide. Spec: `docs/superpowers/specs/2026-09-15-translations-design.md`.

## Nav on a blog page

A user's blog at `ai-thoughts.slopit.io` is **their** place. The nav should not look like slopit.io's marketing nav.

The masthead is a full-width bar with a hairline under it, its contents in a 1080px row above the 720px column. Show at most:
- The blog name or logo (links to the blog index)
- The "Main site" button, when the blog has a `parentSiteUrl`
- The language menu, on a page in four or more languages
- Optional: a "Posts" link if the current page isn't the index

Do **not** show: "Philosophy," "How it Works," "Pricing," or any slopit.io-wide links. Those belong only on the slopit.io marketing site (platform repo).

## Footer

One line, one link: "Powered by SlopIt" → `https://slopit.io`. That's the only slopit.io branding on a user's blog. Pro-tier blogs can disable it (policy enforced in `slopit-platform`, not core).

## Template format

Templates are plain HTML with placeholders. `{{name}}` is HTML-escaped and `{{{name}}}` inserts ready-made HTML. No template engine dependency. Renderer does string substitution before writing to disk, and a placeholder it doesn't know fails the render.

The main variables (the full list is in the two `render(theme…)` calls in `src/rendering/generator.ts`):

- On both pages: `{{lang}}`, `{{dir}}`, `{{blogName}}`, `{{canonicalUrl}}`, `{{feedUrl}}`, `{{themeCssHref}}`, `{{{parentSiteLink}}}`
- On a post: `{{pageTitle}}`, `{{postTitle}}`, `{{postPublishedAt}}`, `{{postPublishedAtDisplay}}`, `{{{coverImage}}}`, `{{{toc}}}`, `{{{postBody}}}`, `{{{factsNote}}}`, `{{{tagList}}}`, `{{{moreFrom}}}`
- On the index: `{{{postList}}}`
- `{{{poweredBy}}}` — HTML for the SlopIt footer. Core always fills it, and a host can remove it with the renderer's `postprocessHtml` hook
- `{{{mastheadName}}}` — the blog's name, or its logo (`logoUrl`) with the name as alt text
- `{{{faviconLink}}}` — `<link rel="icon">` for the blog's `faviconUrl`, else the theme's `favicon.svg`
- `{{{languageMenu}}}` — the masthead language menu on a page in four or more languages, else empty; `{{{translations}}}` (post) and `{{{languageNav}}}` (home) are the row, empty from four languages on

## Brand

A blog may set an `accentColor`, a `logoUrl` and a `faviconUrl` (see `docs/solutions/blog-brand.md`). The accent replaces `--accent` / `--accent-dark` through a trailing `:root` block in the blog's own copy of `style.css`, and recolors the default `favicon.svg`. So a theme must draw every accent through those two custom properties, never a literal color, and keep its favicon's accent as `fill="#ff4f00"`.

CSS is a sibling file loaded via `<link>`. No `<style>` blocks, no Tailwind build. Plain CSS.

## Language and chrome strings

Every post page carries `<html lang="…" dir="…">` from the post's effective language (its own `language`, else the blog's); the index page uses the blog's. Dates are formatted by ICU for that language. Directional CSS (list indents, blockquote rule, tag-pill spacing) uses logical properties so `dir="rtl"` mirrors it. The theme's own labels ("More from this blog", "Main site", "Contents" and so on) come from `src/rendering/strings.ts`, looked up by primary language subtag with English as the fallback. Everything else on the page is the author's content or brand. To add a language: one object in `src/rendering/strings.ts` with every key; the drift-guard test refuses half-translated entries.

## When to add a feature to a theme

Default answer: **don't**. Raise it as a strategy discussion first. The v1 template is deliberately narrow so we can ship fast and so agent-generated content isn't buried under chrome. Saying "no" is the job.

If something really needs to land, ask:

1. Does it serve `content → live link`? (the CLAUDE.md filter)
2. Is it opt-in for the agent or mandatory?
3. Does it need JavaScript? (if yes, it's probably not happening)
4. Does every theme want it, or is it theme-specific?

## Reference

A Medium-style Stitch render of a blog post is saved at `docs/themes-reference/` — screenshot, HTML, and deltas. Good inspiration for v2/v3 aesthetic (stone/coral palette, Satoshi, reading-column width), but its chrome (author avatars, category badges, share icons, styled pull-quotes, marketing-site nav) is explicitly out of scope for v1.
