import sharp, { type Sharp } from 'sharp'

/** A synthetic image that compresses badly, so its file is large. */
export function noiseImage(width: number, height: number): Sharp {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: '#888',
      noise: { type: 'gaussian', mean: 128, sigma: 30 },
    },
  })
}

/** A large JPEG at camera quality, which WebP copies do beat. */
export const noisePhoto = (width: number, height: number): Promise<Buffer> =>
  noiseImage(width, height).jpeg({ quality: 95 }).toBuffer()
