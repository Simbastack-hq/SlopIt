-- 015_media_variants.sql
-- Smaller WebP copies of an uploaded image (src/image-variants.ts):
-- { "width": 2906, "height": 1700, "widths": [480, 960, 1344] }, the
-- original's displayed size and the copies on disk, at
-- `_media/<id>-<width>.webp`. NULL = original only: every upload before
-- this, and small, animated or unprocessable images. Written after the
-- files, so a page never points at a copy that isn't there.

ALTER TABLE media ADD COLUMN variants_json TEXT;
