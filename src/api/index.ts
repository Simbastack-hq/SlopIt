import { Hono } from 'hono'
import type { BrandPolicy } from '../blogs.js'
import type { Store } from '../db/store.js'
import { createDraftApi, type InteractiveDraftsConfig } from '../interactive/draft-api.js'
import type { TranslationPolicy } from '../posts.js'
import type { PublishLimit } from '../publish-limit.js'
import type { MutationRenderer } from '../rendering/generator.js'
import type { Blog } from '../schema/index.js'
import type { OnSignupHook } from '../signup.js'
import type { PreviewUrlFor } from '../preview.js'
import { errorMiddleware } from './errors.js'
import { authMiddleware } from './auth.js'
import { mountDraftRoutes } from './drafts.js'
import { idempotencyMiddleware } from './idempotency.js'
import { mountRoutes } from './routes.js'

export interface ApiRouterConfig {
  store: Store
  /**
   * Per-blog renderer. MUST return a MutationRenderer (not just a
   * Renderer) so mutation primitives (updatePost, deletePost) have
   * file-cleanup available. Shipped `createRenderer` returns
   * MutationRenderer; see spec decision #19 + plan Task 5.4.
   */
  rendererFor: (blog: Blog) => MutationRenderer
  baseUrl: string
  authMode?: 'api_key' | 'none'
  mcpEndpoint?: string
  docsUrl?: string
  skillUrl?: string
  bugReportUrl?: string
  dashboardUrl?: string
  requireEmail?: boolean
  termsUrl?: string
  /**
   * Per-file upload cap in bytes. Default 5_000_000 (5 MB) when undefined.
   * Function form lets platform pass plan-tier values per-blog.
   * Platform passes plan-tier values; self-hosted leaves unset.
   */
  mediaMaxBytes?: number | ((blog: Blog) => number)
  /**
   * Per-blog total media cap in bytes. `null` = unlimited (default).
   * Function form lets platform return null for paid tiers and a finite
   * cap for free.
   * Platform passes plan-tier values; self-hosted leaves unset.
   */
  mediaMaxTotalBytesPerBlog?: number | null | ((blog: Blog) => number | null)
  /**
   * Optional per-blog policy consulted when a write links a post into a
   * translation group (`translationOf` with a slug). A rejection becomes
   * a `TRANSLATIONS_DISABLED` error carrying the policy's `reason` as the
   * message. Unlinking (`translationOf: null`) is never consulted.
   * Platform passes a plan check; self-hosted leaves unset (allowed).
   */
  translationPolicy?: TranslationPolicy
  /**
   * Optional publishing pace per blog, counted across every blog of the
   * same owner (email). Over it, a post is scheduled for the earliest day
   * with room instead of published, and the create/patch response carries
   * `limited` saying when. Also applies to the signup's first post.
   * Platform passes a plan check; self-hosted leaves unset (no limit).
   */
  publishLimit?: PublishLimit
  /**
   * Optional per-blog policy consulted when a blog patch sets a brand
   * field (`accentColor`, `logoUrl`, `faviconUrl`) to a new value. A
   * rejection becomes a `BRANDING_DISABLED` error carrying the policy's
   * `reason` as the message. Clearing a field is never consulted.
   * Platform passes a plan check; self-hosted leaves unset (allowed).
   */
  brandPolicy?: BrandPolicy
  /**
   * Draft previews. When set, draft responses from create, patch and get
   * carry `preview_url`, a private link where the human can see the draft
   * rendered. Core serves no previews; the host signs and serves them.
   * Self-hosted leaves unset (no `preview_url`).
   */
  previewUrlFor?: PreviewUrlFor
  /**
   * Optional hook fired after a blog + API key are created at signup,
   * if (and only if) the caller provided an email. Platform wires this
   * to its email sender (Resend, etc); self-hosters can omit it. Hook
   * failures are best-effort and reported via `email_sent: false` in
   * the signup response — they never fail the signup itself.
   */
  onSignup?: OnSignupHook
  /**
   * Host fields added to the REST signup, create-post and patch-post
   * responses, e.g. the platform's `plan` and `upgrade_url`. REST only:
   * MCP tool results never carry them. Keys must not reuse core's
   * response keys. Self-hosted leaves unset (no extra fields).
   */
  responseFieldsFor?: (blog: Blog) => Record<string, unknown>
  /**
   * Opt-in: lets agents save drafts of interactive attachments on public
   * posts. Nothing here approves, publishes or runs one. The host decides
   * each request in `authority` and limits request rates itself. Needs
   * authMode 'api_key'. Unset: no route exists. See docs/interactive.md.
   */
  interactiveDrafts?: InteractiveDraftsConfig
}

type Vars = { blog: Blog; apiKeyHash: string; skipIdempotencyRecord?: boolean }

/**
 * Factory for the core REST router. Consumers mount this under their
 * own Hono instance. See the spec for the full route list + auth model.
 */
export function createApiRouter(config: ApiRouterConfig): Hono<{ Variables: Vars }> {
  const app = new Hono<{ Variables: Vars }>()
  const drafts = createDraftApi(config)
  app.onError(errorMiddleware)
  app.use('*', authMiddleware({ store: config.store, authMode: config.authMode ?? 'api_key' }))
  if (drafts !== null) mountDraftRoutes(app, drafts)
  app.use('*', idempotencyMiddleware({ store: config.store }))
  mountRoutes(app, config)
  return app
}
