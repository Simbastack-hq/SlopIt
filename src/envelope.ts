import { ZodError } from 'zod'
import { SlopItError, type SlopItErrorCode } from './errors.js'

export interface Envelope {
  code: string
  message: string
  details: Record<string, unknown>
  statusHint: number
}

const CODE_TO_STATUS: Record<SlopItErrorCode, number> = {
  BAD_REQUEST: 400,
  BLOG_NAME_CONFLICT: 409,
  BLOG_NAME_RESERVED: 400,
  EMAIL_REQUIRED: 400,
  BLOG_NOT_FOUND: 404,
  POST_SLUG_CONFLICT: 409,
  POST_SLUG_RESERVED: 400,
  POST_NOT_FOUND: 404,
  TRANSLATION_CONFLICT: 409,
  TRANSLATIONS_DISABLED: 403,
  BRANDING_DISABLED: 403,
  UNAUTHORIZED: 401,
  IDEMPOTENCY_KEY_CONFLICT: 422,
  NOT_IMPLEMENTED: 501,
  MEDIA_NOT_FOUND: 404,
  MEDIA_TYPE_UNSUPPORTED: 400,
  MEDIA_TOO_LARGE: 413,
  MEDIA_QUOTA_EXCEEDED: 413,
  FACT_NOT_FOUND: 404,
  FACT_NAME_INVALID: 400,
  FACT_VALUE_INVALID: 400,
  FACT_CONFIRMED_AT_INVALID: 400,
  FACT_CONFLICT: 409,
  FACT_IN_USE: 409,
  FACT_LIMIT: 413,
  FACT_FANOUT: 413,
  FACT_IN_HEADING: 400,
  FACT_IN_URL: 400,
  FACT_NOT_ALLOWED_HERE: 400,
  // The write is saved; re-rendering the blog's pages failed and is retried
  // by the next facts call or post write (see facts.ts).
  FACT_RENDER_PENDING: 500,
  PUBLISH_AT_INVALID: 400,
  // The host's publishing pace leaves no free day within MAX_SCHEDULE_DAYS.
  PUBLISH_LIMIT_FULL: 429,
  INVITE_INVALID: 400,
  INTERACTIVE_TOOL_ACTIVE: 409,
}

/**
 * Map any thrown value to the transport-agnostic envelope. REST wraps
 * this in its JSON response body; MCP wraps it in
 * { isError: true, content, structuredContent }.
 *
 * Side effect: unhandled errors are logged via console.error so the
 * consumer's logger sees them regardless of transport.
 */
export function mapErrorToEnvelope(err: unknown): Envelope {
  if (err instanceof ZodError) {
    return {
      code: 'ZOD_VALIDATION',
      message: 'Request body failed schema validation',
      details: { issues: err.issues },
      statusHint: 400,
    }
  }
  if (err instanceof SyntaxError) {
    return {
      code: 'BAD_REQUEST',
      message: 'Malformed JSON body',
      details: { message: err.message },
      statusHint: 400,
    }
  }
  if (err instanceof SlopItError) {
    const statusHint = CODE_TO_STATUS[err.code] ?? 500
    return {
      code: err.code,
      message: err.message,
      details: err.details,
      statusHint,
    }
  }
  console.error('[slopit] unhandled error:', err)
  return {
    code: 'INTERNAL_ERROR',
    message: 'An internal error occurred',
    details: {},
    statusHint: 500,
  }
}
