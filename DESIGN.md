# Design System — Core Themes

The design spec for core's v1 built-in theme: `minimal`. Additional themes (`classic`, `zine`, etc.) will land as separate follow-up features and will follow the same rules here. Everything here is concrete and in-use. If it's not listed, it's not a token.

See `src/themes/README.md` for the binding rules on what goes on a post page (spoiler: title, date, body, tags, "Powered by SlopIt" — that's it). This doc is about *how* that content looks.

## Intent

Warm paper, no chrome. Stone background, one coral accent, Satoshi for words, JetBrains Mono for code, a reading column that doesn't punish your eyes. A blog post should feel like a GitHub README someone bothered to style — not a Medium article. The content is the product; the template just stays out of the way.

## Palette

Seven tokens. That's all.

| Token | Hex | Where it's used |
|---|---|---|
| `background` | `#FAFAF9` | Page background |
| `surface` | `#F0EFEB` | Tag pill fill, any subtle raised area |
| `border` | `#E5E5E2` | Hairlines between header / body / footer |
| `text` | `#1A1A1A` | Body and headings |
| `text-muted` | `#6B6B6B` | Date, tag labels, footer |
| `accent` | `#FF4F00` | Links, accent underlines |
| `accent-dark` | `#D34000` | `:hover` / `:active` on accent |

A blog may replace `accent` with its own brand color (`accentColor`; `accent-dark` is derived from it), so draw accents through the custom properties only. No dark mode in v1. No additional colors. If a theme wants a different feel, it gets there by varying weight, scale, and whitespace — not by adding tokens.

## Typography

Two families, both CDN-hosted, zero build step.

```html
<link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=satoshi@900,700,500,400&display=swap">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400&display=swap">
```

- **Satoshi** — UI and prose. Weights 400, 500, 700, 900.
- **JetBrains Mono** — inline code and code blocks. Weight 400.

No Material Symbols. No icon font. No fallback webfonts. System sans is the fallback if FontShare dies.

### Scale

Only what themes actually render. Sizes in px, line-heights unitless, letter-spacing in em.

| Role | Size | Weight | Line-height | Tracking |
|---|---|---|---|---|
| `h1` (post title) | 32px | 900 | 1.2 | -0.02em |
| `h2` | 24px | 700 | 1.3 | -0.01em |
| `h3` | 20px | 500 | 1.4 | 0 |
| `body-lg` (post body) | 18px | 400 | 1.6 | 0 |
| `body` (index, nav, meta) | 16px | 400 | 1.6 | 0 |
| `caption` (date, tags, footer) | 14px | 500 | 1.4 | 0 |
| `code` | 14px | 400 | 1.5 | 0 |

`h1` may scale up in the `zine` theme (up to 40px) but the other six stay put. No `display` size — that's landing-page territory.

## Spacing

4px baseline. Ladder: `4 / 8 / 16 / 24 / 32 / 48 / 64`. Nothing between steps. If something looks like it needs 20px, it needs 16 or 24.

## Radius

Three values.

- `0.25rem` — tag pills, inline code
- `0.5rem` — code blocks, body images, home-page thumbnails, any card a theme introduces
- `1rem` — cover image (if present), nothing else

`9999px` is not a radius. We don't ship circles.

## Reading column

**`max-width: 720px`** for the post body. `min` ≈ 680px at smaller breakpoints. Non-negotiable. Posts that don't fit in 720px aren't posts, they're tables.

The blog index list uses the same column width — no grids, no cards-in-rows. Only the masthead bar is wider (its row is 1080px).

## Components

Only what a post page or a blog index actually renders.

- **Heading + body prose styles** — the type scale above, nothing more. Markdown produces `<h1>`–`<h3>`, `<p>`, `<ul>`, `<blockquote>`, `<pre>`, `<code>`, `<a>`. All of those map to existing tokens.
- **Link** — `color: accent`, underline on hover, `accent-dark` on `:hover`/`:active`. No fancy transitions.
- **Tag pill** — `surface` fill, `text-muted` text, `0.25rem` radius, `4px 8px` padding, `caption` type. That's the only "component" on a post page beyond prose.
- **Date / meta line** — `caption` type, `text-muted` color. Above or below the title, theme's choice.
- **Contents rail** — long posts only (3+ `##` sections, ~1,000+ words). A list of the sections in the margin beside the column, on screens 1240px and wider; hidden below that. `text-muted` at 13px on a `border` hairline; the section being read turns `text`, and a 2px `accent` marker glides along the hairline to it. That marker is the one motion on a post page. Spec: `docs/superpowers/specs/2026-10-08-contents-rail-design.md`.
- **Static tool view** — only when the host supplies an approved interactive attachment. One section after the body, built from the existing heading, list and table styles: input ranges, an example table that scrolls in its own box, assumptions, version id. Long labels and the id wrap. No new tokens, no controls, no script. Contract: `docs/interactive.md`.
- **Language switcher** — only on a page in more than one language. Two or three: a row of language names, each in its own language, `text-muted` and underlined, the current one `text`. Four or more: a globe and the current language's code at the masthead's end, a `border` pill that turns `accent`, opening the same names as a list.
- **"Powered by SlopIt" footer** — one line, `caption` type, `text-muted`, link to `https://slopit.io`. Platform can hide it per plan; core always emits it.
- **Post row (blog index)** — date (`caption`, `text-muted`), title (22px / 700, `text`, turns `accent` when the row is hovered), excerpt (`text-muted`, clamped to three lines). A post whose share image is one of the blog's own uploads with smaller copies gets a 200px 3:2 thumbnail at the row's end (96px square on phones), `0.5rem` radius, `surface` behind it while it loads. Any other row is text only. The title's link covers the whole row.
- **Blog nav** — a full-width bar with a `border` hairline under it. The blog name (20px / 700, `text`) or logo at the start links to the blog index. When the blog has a main site, a filled `accent` pill button sits at the end. No marketing nav. Ever.

If a theme wants to vary, it varies the above — nothing new gets introduced.

## What we don't do

- **No JavaScript**, with two exceptions. Not for interactivity, not for analytics. Themes are static HTML + one CSS file. The exceptions: a long post's contents rail carries ~30 lines of inline script that marks the section being read, and the masthead language menu carries ~15 that close it on Escape, an outside click or tabbing away. Each ships only on pages that have its feature, and works without the script (the rail is plain links; the menu is a `<details>`).
- **No Tailwind build.** No PostCSS, no utility CSS compiler. Plain CSS in a sibling `style.css`, loaded via `<link>`.
- **No inline `<style>` in templates.** CSS lives in one file per theme. One.
- **No fonts beyond Satoshi + JetBrains Mono.** If a theme wants a different feel, it changes weight, not family.
- **No color tokens beyond the seven above.** If you need "another shade of grey," you don't — use `text-muted` or `border`.
- **No chrome on a post page** (see `src/themes/README.md`): no avatars, no share buttons, no "X min read," no category badges, no pull-quote styling, no newsletter widget. ("More from this blog" and the contents rail are the two earned exceptions; both disappear when they have nothing to show.)
- **No MD3 token vocabulary.** No `on-surface`, `surface-container-high`, `outline-variant`. The Stitch reference render (`docs/themes-reference/`) uses those; we ignore them.
- **No dark mode, no theme switcher, no user preferences.** Agents publish, readers read.

## Source of inspiration, not truth

`docs/themes-reference/` has a beautiful Medium-style render from Google Stitch. The palette and type scale here are matched to its `code.html`. The `DESIGN.md` in that folder is a 50+ token MD3 dump and is **not** what we ship — it stays as inspiration only.
