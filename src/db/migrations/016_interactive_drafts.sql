-- 016_interactive_drafts.sql
-- Immutable drafts of interactive post attachments (src/interactive/drafts.ts).
-- Nothing in core writes here unless a host builds that service, and there is
-- no approval or publish state: a row here is only ever a draft.
--
-- One row is both the draft and the receipt for the request that made it, so
-- neither can exist without the other. A retry is recognised by comparing the
-- request with the row its idempotency key made.
--
-- owner_id: from the host's authority, never from the request. Core has no owners.
-- manifest: canonical attachment JSON, including untrusted program text. Data only.
--
-- Drafts go with their post (and so with its blog). Post ids are not reused,
-- so revision numbers never restart.

CREATE TABLE IF NOT EXISTS interactive_drafts (
  post_id           TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  revision          INTEGER NOT NULL CHECK (revision >= 1),
  blog_id           TEXT NOT NULL,
  owner_id          TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL,
  version_id        TEXT NOT NULL,
  article_revision  TEXT NOT NULL,
  manifest_digest   TEXT NOT NULL,
  manifest          TEXT NOT NULL,
  engine_version    TEXT NOT NULL,
  renderer_version  TEXT NOT NULL,
  fallback_version  TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (post_id, revision),
  UNIQUE (owner_id, blog_id, idempotency_key)
);

CREATE TRIGGER IF NOT EXISTS interactive_drafts_immutable
BEFORE UPDATE ON interactive_drafts
BEGIN
  SELECT RAISE(ABORT, 'interactive drafts are immutable');
END;
