import type { HostedImage } from '../media.js'
import { escapeHtml } from './templates.js'

/** A blog's own uploads that have smaller copies, by absolute URL. */
export type HostedImages = ReadonlyMap<string, HostedImage>

// The theme's slots in CSS pixels; keep in step with style.css. The column
// is 720px less 24px of padding a side. A list thumbnail is a 200×133 box,
// 96×96 on phones, that the image covers, so a wide image is drawn wider
// than its box.
const COLUMN = 672
const columnSizes = (max: number) => `min(${max}px, calc(100vw - 48px))`

export const coverSizes = columnSizes(COLUMN)
// `max-width: 100%`: a body image never grows past its own width.
export const bodySizes = (image: HostedImage) => columnSizes(Math.min(image.width, COLUMN))
export const thumbSizes = ({ width, height }: HostedImage) => {
  const covering = (boxWidth: number, boxRatio: number) =>
    Math.ceil(boxWidth * Math.max(1, width / height / boxRatio))
  return `(max-width: 560px) ${covering(96, 1)}px, ${covering(200, 1.5)}px`
}

/**
 * The blog's own upload an image `src` on `pageUrl` points at, if it has
 * smaller copies. The whole URL must match: a media id on another host or
 * under another blog's path is someone else's image.
 */
export function findHosted(
  images: HostedImages,
  src: string,
  pageUrl: string,
): HostedImage | undefined {
  if (images.size === 0 || !URL.canParse(src, pageUrl)) return undefined
  return images.get(new URL(src, pageUrl).href)
}

/**
 * Offer the browser an image's smaller copies around its finished `<img>`,
 * which stays as it was: its `src`, the original, is what a browser without
 * WebP loads.
 */
export function renderPicture(img: string, image: HostedImage, sizes: string): string {
  return `<picture><source type="image/webp" srcset="${escapeHtml(image.srcset)}" sizes="${sizes}">${img}</picture>`
}

/**
 * Give a rendered post body's own uploads their smaller copies. Runs on the
 * finished HTML, where author HTML is already stripped and code is
 * entity-escaped, so the only `<img>` tags are marked's own.
 *
 * These images also load as the reader nears them, except a first image
 * with no cover above it (`firstInView`), which may be in view at once.
 * Others load as before: with no known size, one arriving late would push
 * the text around.
 */
export function addBodyPictures(
  html: string,
  images: HostedImages,
  pageUrl: string,
  firstInView: boolean,
): string {
  let n = 0
  return html.replace(/<img src="([^"]*)"(?:[^">]|"[^"]*")*>/g, (img, src: string) => {
    const lazy = n++ === 0 && firstInView ? '' : ' loading="lazy"'
    const image = findHosted(images, src, pageUrl)
    if (image === undefined) return img
    const size = ` width="${image.width}" height="${image.height}"`
    return renderPicture(
      `${img.slice(0, -1)}${size}${lazy} decoding="async">`,
      image,
      bodySizes(image),
    )
  })
}
