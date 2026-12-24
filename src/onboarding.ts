import type { Blog, Post } from './schema/index.js'

export interface OnboardingInputs {
  blog: Blog
  apiKey: string
  blogUrl: string // from rendererFor(blog).baseUrl
  baseUrl: string // REST API base
  mcpEndpoint?: string
  schemaUrl: string // always present — core always ships GET /schema
  dashboardUrl?: string
  docsUrl?: string
  skillUrl?: string
  bugReportUrl?: string
  // Email recovery context. `emailProvided` is true if the caller passed
  // an email at signup; `emailSent` is true only if the welcome-email
  // hook resolved without throwing. The two together decide which note
  // to render (success / failure / nothing).
  emailProvided?: boolean
  emailSent?: boolean
  // Signup gave no `name` and core picked `blog.name`.
  nameAutoAssigned?: boolean
  // What this signup already tied to the blog. Neither moves to another
  // blog (and an invite may be single-use), so with either one the hint
  // must not suggest replacing the blog with a fresh signup.
  firstPostCreated?: boolean
  inviteUsed?: boolean
  // The post this signup saved, as stored; `url` only when it went live.
  firstPost?: { slug: string; status: Post['status']; publishAt: string | null; url?: string }
  // The response carries `post_error`. A post may still have been saved.
  firstPostError?: boolean
}

/**
 * The one line that depends on what signup did with its `post`: where that
 * post stands and what to do about it. A post that was saved, even behind
 * a `post_error`, must never get a second one in its place.
 */
function firstPostOpening(inputs: OnboardingInputs): string {
  const { blog, baseUrl, mcpEndpoint, firstPost, firstPostError } = inputs
  const error = firstPostError === true ? ' Tell the user what `post_error` says.' : ''

  if (firstPost === undefined) {
    return error === ''
      ? 'You have a SlopIt blog with no posts yet. Ask the user what to write about, and publish only once the user has approved it.'
      : `You have a SlopIt blog, but its first post was not saved.${error} Retry that post only if they agree.`
  }
  const { slug, status, publishAt, url } = firstPost
  if (status === 'published') {
    return url !== undefined
      ? `You have a SlopIt blog. Its first post is live, so don't post it again: ${url}`
      : `You have a SlopIt blog. Its first post "${slug}" is saved but may not be live.${error} Check the blog URL for it; don't post it again.`
  }
  if (publishAt !== null) {
    return `You have a SlopIt blog. Its first post "${slug}" is not live yet: it goes live by itself at ${publishAt}.${error} Don't publish it early, replace it or post it again.`
  }
  const mcp = mcpEndpoint !== undefined ? ' (MCP: update_post)' : ''
  return `You have a SlopIt blog. Its first post "${slug}" is a draft, not live.${error} Don't replace it or post it again: once the user approves it, PATCH ${baseUrl}/blogs/${blog.id}/posts/${slug} with {"status":"published"}${mcp}.`
}

/**
 * Pure generator. Produces the onboarding block (Proof-style)
 * the platform returns in POST /signup's response. Structural guarantees
 * (an opening that says where the first post stands, labeled identifier
 * lines, HTTP path + optional MCP path, remember-this-blog pointer, reply
 * step, progressive-disclosure More: section) are
 * tested in tests/onboarding.test.ts. No slopit.io literals — all URLs
 * arrive as inputs.
 */
export function generateOnboardingBlock(inputs: OnboardingInputs): string {
  const {
    blog,
    apiKey,
    blogUrl,
    baseUrl,
    mcpEndpoint,
    schemaUrl,
    dashboardUrl,
    docsUrl,
    skillUrl,
    bugReportUrl,
    emailProvided,
    emailSent,
    nameAutoAssigned,
    firstPostCreated,
    inviteUsed,
  } = inputs

  const lines: string[] = []

  lines.push(firstPostOpening(inputs))
  lines.push('')
  lines.push(`Your blog:   ${blogUrl}`)
  lines.push(`API key:     ${apiKey}`)
  lines.push(`Blog id:     ${blog.id}`)

  if (nameAutoAssigned === true) {
    const attached = [
      ...(firstPostCreated === true ? ['the first post'] : []),
      ...(inviteUsed === true ? ['the invite'] : []),
    ]
    lines.push('')
    lines.push(
      `No name was given, so this blog is named "${blog.name}". Tell the user. A name can't be changed later.` +
        (attached.length === 0
          ? ' If they want a different one, call signup again with `name` and use that blog instead.'
          : ` A new signup would be a separate blog that won't carry over ${attached.join(' or ')}.`),
    )
  }

  // Recovery hint, honest about send outcome. Skipped entirely when no
  // email was provided so the no-email path stays unchanged.
  if (emailProvided === true) {
    lines.push('')
    if (emailSent === true) {
      lines.push('We sent a copy of this key to your email. Save it; it is your only way back in.')
    } else {
      lines.push(
        'Email send FAILED — save this key now. It is the only copy and we cannot recover it.',
      )
    }
  }

  lines.push('')
  lines.push('Step 1 — publish each new post only once the user has approved it. No test or filler')
  lines.push('  posts (pick one path):')
  lines.push('')
  lines.push('  HTTP:')
  lines.push(`    POST ${baseUrl}/blogs/${blog.id}/posts`)
  lines.push(`    Authorization: Bearer ${apiKey}`)
  lines.push('    Content-Type: application/json')
  lines.push('    {"title":"<title>","body":"<markdown>"}')

  if (mcpEndpoint !== undefined) {
    lines.push('')
    lines.push('  MCP:')
    lines.push(`    create_post(blog_id="${blog.id}", title="<title>", body="<markdown>")`)
  }

  lines.push('')
  lines.push(
    "Step 2 — once a post is live, fetch its URL and confirm it renders. If it doesn't, tell the",
  )
  lines.push("  user; don't post it again.")
  lines.push('')
  // Step 3: a pointer the harness reads on later runs, so "write a post"
  // next week lands here without a new signup. It names WHERE the key is,
  // never the key. Longer form: the SKILL file's "After signup" section.
  lines.push(
    'Step 3 — remember this blog, so later posts in this project come here without a new signup.',
  )
  lines.push("  Save the note below where you will see it on every run: the project's agent")
  lines.push(
    '  instructions file if it has one (AGENTS.md, CLAUDE.md, .cursor/rules), or your memory.',
  )
  lines.push('  NEVER write the API key itself into the note or any committed file (AGENTS.md,')
  lines.push(
    '  CLAUDE.md, README, code). Keep the key in an env var (e.g. SLOPIT_API_KEY), a secret',
  )
  lines.push("  manager or your harness's credential store, and write in the note where it is.")
  lines.push('')
  lines.push('    ## Blog')
  lines.push(`    This project's blog is on SlopIt: ${blogUrl} (blog id ${blog.id}).`)
  lines.push(
    `    Publish with POST ${baseUrl}/blogs/${blog.id}/posts` +
      (mcpEndpoint !== undefined ? ` or the MCP tool create_post (${mcpEndpoint}).` : '.'),
  )
  if (skillUrl !== undefined) lines.push(`    Instructions: ${skillUrl}`)
  lines.push('    API key: in <where you stored it>. Never commit it.')
  lines.push('')
  lines.push('Step 4 — reply to the user. Only if a post is live, start with its URL:')
  lines.push('  "Published my first post to SlopIt: <url>"')
  lines.push(
    '  If the response that put it live has `next_post_hint`, follow it once, after the URL.',
  )
  lines.push(
    '  Otherwise say where things stand, with the `preview_url` or `limited` reason if this',
  )
  lines.push('  response has one.')
  lines.push('')
  lines.push('More:')
  lines.push(`  - Schema: ${schemaUrl}`)
  if (dashboardUrl !== undefined) lines.push(`  - Dashboard: ${dashboardUrl}`)
  if (docsUrl !== undefined) lines.push(`  - Agent docs: ${docsUrl}`)
  if (skillUrl !== undefined) lines.push(`  - Instructions file: ${skillUrl}`)
  if (bugReportUrl !== undefined) lines.push(`  - Report a bug: ${bugReportUrl}`)

  return lines.join('\n')
}
