---
title: Smaller copies of uploaded images — made at upload, matched by exact URL
tags: [media, rendering, performance, migrations]
severity: p2
date: 2026-12-26
applies-to: [core, platform, self-hosted]
---

## Rule

`uploadMediaWithVariants` (REST and MCP) stores the original, then writes WebP copies next to it as `_media/<id>-<width>.webp` and records them in `media.variants_json`. Pages offer the copies through `<picture>` only when an image's absolute URL equals the URL of one of **this blog's** uploads. `NULL` means "original only", and that is always a valid state. Nothing is encoded at render or read time, and the server never fetches an image from another site.

## Why

- **A failed copy never fails an upload.** The original is committed first. A broken file, a timeout, over 40 megapixels, or a full line (below) logs one line and leaves the original alone. A skipped image stays original-only until it is uploaded again.
- **A burst waits in line, briefly.** Two images are processed at once per process. Up to 32 more wait in memory, first come first served, holding at most 16 MB of uploads between them and for at most 10 seconds each (20 screenshots at once took about 5 seconds on a 12-core box). The upload request stays open meanwhile, so nothing changes after it has answered and a restart loses no promised work. Past any limit the image keeps its original only. A finished image hands its slot straight to the next in line, so the count of active images can't drift or overshoot.
- **Memory follows pixels, not bytes.** A 5 MB PNG can unpack to gigabytes, so the pixel limit matters more than the upload cap.
- **Files first, row last.** The `UPDATE` is the commit point, so a page can't point at a copy that isn't there. If it changes no row (the media was deleted during the encode), the files are removed. Delete works by the `<id>-` file prefix, so it also catches files a crash left behind.
- **The quota counts originals only.** An upload gets at most three copies, each smaller than the original. That is the only limit on their size, so together they can outweigh it, in theory by just under three times. Expect well under the original's size for big images and about 1.5 times it for ones already compressed hard. Size disks for that.
- **Each copy is compared with the original, not their total.** A cap on the total dropped the phone-sized copies first, on the already-compressed JPEGs where phones needed them.
- **Animated files are skipped on purpose.** The decoder returns an animated PNG's first frame without saying so, so `acTL` is looked for by hand. WebP reports its page count.
- **`uploadMedia` is still synchronous and original-only**, for consumers that call it directly. They must switch to `uploadMediaWithVariants` to get copies.
- **Only sized images are lazy in the body.** Without `width` and `height`, a late image pushes the text the reader is on, so remote images load as they always did.
- **The blog index shows only images with copies.** Any other share image (remote, a video's thumbnail, an old or animated upload) would load in full to fill a 96px box on phones, so that row is text only. The post page and link previews still use it.
- **`sizes` repeats the theme's CSS widths.** Change the column or the list thumbnail in `style.css` and `src/rendering/picture.ts` must follow, or browsers pick the wrong copy.

## Limits

- Media uploaded before migration 015 has no copies. Upload it again and use the new URL to request copies.
- After a blog moves to a new host, posts that still hold the old host's image URL show the original.
- `sharp` ships a binary per platform. Install dependencies on the OS and CPU that run the server; without the binary, uploads still work, original only.

## Example / proof

- Code: `src/image-variants.ts` (encode, limits), `src/media.ts` (files and row), `src/rendering/picture.ts` (markup)
- Tests: `tests/media.test.ts` → "uploadMediaWithVariants"; `tests/rendering.test.ts` → "smaller copies of uploaded images"
