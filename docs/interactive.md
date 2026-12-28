# Interactive attachments: host contract

For developers embedding `@slopit/core`. Off by default: until a host opts in, no route or MCP tool exists and every page is unchanged.

An attachment is JSON describing a small calculator for one published post: inputs, outputs, worked examples and a program. The program is a short arithmetic recipe ([formula-v1](#program-formula-v1)), never JavaScript or any other code. Core does two separate things with it:

1. **Drafts.** Agents save attachments over REST or MCP. Core checks and stores them.
2. **Static view.** The renderer shows an attachment the host has approved, without JavaScript.

Core has no approval step. Saving and rendering check that the program is a well-formed formula, but never calculate it or compare it with the examples: a host does that before its owner approves. Core's pages are a static view, not a working calculator.

## 1. Accept drafts

Pass the same `interactiveDrafts` to `createApiRouter` and `createMcpServer`. Every field is required. API-key auth is too: `authMode: 'none'` throws.

```ts
const interactiveDrafts: InteractiveDraftsConfig = {
  // Recorded in every draft. `engine` names the formula version you calculate with.
  versions: { engine: 'formula-v1', renderer: 'renderer-1', fallback: 'fallback-1' },
  maxBytes: 65_536, // 1 to 65,536
  maxDraftsPerPost: 20, // for the life of the post
  authority: (credential, target) => {
    const owner = currentOwner(target.blogId) // your lookup
    if (!owner || !mayWriteDrafts(credential, target)) return null
    return { ...target, ownerId: owner.id, isPublic: isPublicNow(target) }
  },
}
```

`authority` runs on every read and save, retries included:

- It must be synchronous. For a save it runs inside the write transaction, so read current state from the same database, not a cache.
- Return `isPublic: true` only if anyone can read the blog and the post right now. Core checks that the post is published, but can't know if the blog is private.
- `ownerId` must be a stable id: 1 to 200 visible ASCII characters, no spaces.
- Rate limits are the host's job.

If you serve `generateSkillFile`, pass it `interactiveDrafts: true` so agents get the endpoints, tools, retry rules, attachment format and formula rules.

### REST and MCP

| | REST | MCP |
|---|---|---|
| Read revisions | `GET /blogs/:id/posts/:slug/interactive-drafts` | `get_interactive_revisions` |
| Save a draft | `POST` to the same path | `save_interactive_draft` |
| `article_revision`, `expected_revision` | query parameters, once each, no others | arguments |
| Retry key | `Idempotency-Key` header, required | `idempotency_key`, required |
| Attachment | the raw request body | `attachment`, JSON as a string |

Read the revisions first, then the post, then save with `expected_revision` set to `latest_revision` (0 for the first draft). If the post or its drafts changed in between, the save is refused.

A save returns `{ draft, replayed }`. `draft` is a receipt with `state: "draft"`, `revision`, `articleRevision`, `versionId`, `manifestDigest` and `versions`. It never contains the program.

| Code | HTTP | What to do |
|---|---|---|
| `BAD_REQUEST` | 400 | Fix the field named in the message. |
| `ATTACHMENT_INVALID` | 400 | Fix `details.field`. |
| `BLOG_NOT_FOUND` | 404 | Use the key's own blog id. |
| `POST_NOT_FOUND` | 404 | Missing, unpublished, not public or not allowed: the answer is the same for all, even when the attachment or a revision is wrong too. |
| `ARTICLE_CHANGED`, `DRAFT_CHANGED` | 409 | Read the revisions and the post again. Save with a new key. |
| `ATTACHMENT_TOO_LARGE` | 413 | Shrink it to the host's `maxBytes`. |
| `DRAFT_LIMIT` | 413 | The post can't take more drafts. |
| `IDEMPOTENCY_KEY_CONFLICT` | 422 | The key was used for a different request. Use a new one. |
| `DRAFT_UNAVAILABLE` | 503 | Retry with the same key. |

### Revisions are immutable

- A save adds a revision and never edits one. The database refuses updates. Drafts are deleted only with their post.
- A retry with the same key and request returns the original receipt, even at the draft limit or after an edit, as long as access lasts.
- `articleRevision` is a digest of the stored post and the live facts it shows. Any edit changes it.
- `versionId` binds the owner, blog, post, article revision, attachment and `versions`.

## 2. Show an approved attachment

Approval lives in the host. Pass `trustedAttachment` to `createRenderer` and return an attachment only while its approval covers the exact post being rendered:

```ts
trustedAttachment: (post) => {
  const approval = findApproval(post.id) // your record; null once withdrawn
  if (!approval) return null
  // null if `post` is not the post as stored now
  if (approval.articleRevision !== renderedArticleRevision(store, post)) return null
  return { attachment: approval.attachment, versionId: approval.versionId }
},
```

- Use `renderedArticleRevision(store, post)` here, not `currentArticleRevision(store, blogId, postId)`. The second describes the stored post, which may be newer than the copy being rendered.
- Core makes the same check on whatever you return. If `post` differs from the stored post in any field, that page or `<slug>.md` is written without the view. Feeds always read the stored posts.
- Core checks the attachment's shape and the `versionId` format. It can't check that they belong together, or that your approval was for this revision.
- Core exports no reader for saved drafts. Read `manifest` from `interactive_drafts` by `post_id` and `revision`, and pass its UTF-8 bytes to `parseAttachment`.
- After approving or withdrawing, call `renderPost` for that post. Files on disk don't change until then.
- An invalid attachment or `versionId` fails the render. So does a post whose unclosed blocks leave no safe place for the view (see [Unclosed blocks](#unclosed-blocks-in-the-post)). If `renderPost` throws after an approval, withdraw it: until you do, every write that re-renders this post fails too.
- If you wrap the renderer, pass through both `rendersAttachments` and `showsAttachment`. Omitting the guard on an enabled renderer causes edits and translation adoption to fail with a server error.
- An approved tool belongs to the exact post its owner reviewed. Editing that post or adopting it as a translation returns `INTERACTIVE_TOOL_ACTIVE` (409) while the tool is live. Ask the blog owner to stop the tool in review before retrying. Unpublishing and deleting the post remain available.

| Output | What is added |
|---|---|
| Post page | One section after the body: input ranges, example table, diagram as lists, assumptions with their date, version id |
| `<slug>.md` | The same content as Markdown |
| RSS item | One line: title, summary, assumptions date |

Table rows and diagram points are numbered from 1 in the attachment's order, and connections name points by number. Labels that differ in the attachment can look the same once made safe to show; the numbers keep them apart.

The view says that the publisher supplied the examples and they are not independently verified. It adds no script, and the program is in none of these files.

### Unclosed blocks in the post

A code fence, comment or `<pre>` left open at the end of a post would swallow the view in `<slug>.md`. The stored post never changes, but the file may:

- Normally the file has the author's text exactly, plus one closing line (such as ` ``` ` or `-->`) if a block is open.
- Core's renderer removes `<script>`, `<style>` and `<iframe>` blocks before it reads Markdown, and other readers don't. In rare posts that changes which block is open at the end. The file then has the text with those blocks removed, as on the post page, plus the closing line if needed.
- If neither gives every reader the same end, the render fails and says to close the post's fences and tags. This takes malformed input, such as one tag split around another.

Without an approved attachment, the file always has the author's text exactly.

## Limits

- Public, published posts only. A post in a translation group, or one showing live facts, can have drafts saved but never shows an attachment.
- The view's fixed wording is English on every page.
- Numbers are integers. An output's `decimals` moves the decimal point for display.
- Programs are `formula-v1` only. Core runs no publisher code and has no option to.

## Attachment format, version 1

A complete example. The figures are made up.

```json
{
  "version": 1,
  "title": "Trip cost",
  "summary": "Multiplies nights by a made-up nightly rate.",
  "asOf": "2026-01-15",
  "assumptions": ["Every night costs the same."],
  "inputs": [
    { "label": "Nights", "unit": "nights", "min": 1, "max": 14, "step": 1, "initial": 3 },
    { "label": "Rate", "unit": "USD", "min": 50, "max": 300, "step": 10, "initial": 100 }
  ],
  "outputs": [{ "label": "Total", "unit": "USD", "view": "number", "decimals": 2 }],
  "diagram": null,
  "program": "mul x0 x1\nmul r0 100\nreturn r1",
  "examples": [
    { "xs": [3, 100], "ys": [30000] },
    { "xs": [5, 120], "ys": [60000] }
  ]
}
```

Every field is required and unknown fields are refused.

| Field | Rule |
|---|---|
| Whole attachment | At most 65,536 bytes of UTF-8 JSON, or the host's lower `maxBytes` |
| `title`, `summary` | One line, at most 100 and 400 characters |
| `asOf` | A real date, `YYYY-MM-DD` |
| `assumptions` | 1 to 8, each one line of at most 200 characters |
| `inputs` | 1 to 6. `step` divides the range evenly; `initial` is on a step |
| `outputs` | 1 to 12. `view` is `number` or `bar`; `decimals` is 0 to 2. All bars share one unit and `decimals` |
| `label`, `unit` | At most 60 and 24 characters. Labels are unique in their list |
| `diagram` | `null`, or 1 to 12 `nodes` (`label`, `x` and `y` from 0 to 100, `output` index) and 0 to 20 `edges` (`from` and `to` node indexes) |
| `program` | A formula of 1 to 16,384 bytes, see below. Anything else is refused with field `program`, reason `syntax` |
| `examples` | 2 to 6 with different `xs`, in the order of `inputs` and `outputs`. The first uses every `initial` value |
| Numbers | Plain integers from -1,000,000,000 to 1,000,000,000 |

## Program: formula-v1

Vehicles with 6 seats at USD 300.00 each, shared by `x0` guests. Returns vehicles, total cents and cents per guest:

```
ceildiv x0 6
mul r0 30000
rounddiv r1 x0
return r0 r1 r2
```

In JSON that is `"ceildiv x0 6\nmul r0 30000\nrounddiv r1 x0\nreturn r0 r1 r2"`. For 7 guests it gives 2, 60000 and 8571.

- **Rows.** 0 to 64 arithmetic rows of `operator operand operand`, then exactly one `return` row with one operand per output. Rows end with LF or CRLF. Blank lines are refused, so there is no newline after `return`. Spaces and tabs may surround any word.
- **Operators.** `add`, `sub`, `mul`, `min`, `max`, and three divisions of the first operand by the second: `ceildiv` rounds up, `floordiv` rounds down, `rounddiv` rounds to the nearest integer with halves away from zero.
- **Operands.** A plain integer (no `+`, leading zeros or `-0`), a declared input `x0` to `x5`, or an earlier row `r0` to `r63`. Both count from 0.
- **Range.** Every input, row result and output is an exact integer from -1,000,000,000 to 1,000,000,000. A result outside that, or a zero divisor, fails the calculation. Nothing is clamped.

Two assumptions to hold on to:

- A well-formed formula can still be wrong, or fail for some inputs. Before approval, the host must calculate every example and compare it exactly with `ys`. That covers the examples only, so a reader's own inputs can still fail, and the host needs a plain message for that.
- Readers see the assumptions, not the program, so the prices and the rounding rule belong in `assumptions`.

### The module

`src/interactive/formula.ts` builds to `dist/interactive/formula.js`: one ES module with no imports, for Node and browsers alike. Serve that file unchanged, so the review and the reader calculate the same way.

- `validateFormula(program, inputCount, outputCount)` checks syntax and references.
- `calculateFormula(program, xs, outputCount)` returns the results in output order.

Both throw one fixed message that never quotes the program or the inputs. They check only the formula's own rules, so check a reader's inputs against the declared ranges and steps first. The meaning of `formula-v1` never changes; a change gets a new name.
