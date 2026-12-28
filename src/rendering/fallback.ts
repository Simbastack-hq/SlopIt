import { Marked } from 'marked'
import {
  validateAttachment,
  type AttachmentDiagram,
  type InteractiveAttachment,
} from '../interactive/attachment.js'
import { stripDangerousBlocks } from './markdown.js'
import { escapeHtml } from './templates.js'

// The static, script-free view of a version 1 interactive attachment: what
// a reader without JavaScript, a feed and another agent get. Pure, and the
// program text is never read here, so it cannot reach any output.

/** An attachment its host has already approved for one exact post revision. */
export interface TrustedAttachment {
  attachment: InteractiveAttachment
  /**
   * The full immutable version id, `sha256:` and 64 lowercase hex digits.
   * Only its form is checked here: the host must pair it with this exact
   * attachment and with the post it is rendered on.
   */
  versionId: string
}

export interface StaticFallback {
  /** One `<section>` for the post page. */
  html: string
  /** The same content for the `.md` twin, with no newline at the end. */
  markdown: string
  /** One line of plain text for feeds. Not escaped for HTML or XML. */
  feedText: string
}

const VERSION_ID = /^sha256:[0-9a-f]{64}$/

const NOTICE = 'The publisher supplied these examples. They have not been independently verified.'

/** Throws on an invalid attachment or version id: a host bug, never reader-facing. */
export function renderFallback({ attachment, versionId }: TrustedAttachment): StaticFallback {
  validateAttachment(attachment)
  // `test` would turn a one-item array into a matching string.
  if (typeof versionId !== 'string' || !VERSION_ID.test(versionId)) {
    throw new TypeError('versionId must be sha256: followed by 64 lowercase hex characters')
  }
  return {
    html: renderHtml(describe(attachment, htmlText), versionId),
    markdown: renderMarkdown(describe(attachment, markdownText), versionId),
    feedText: renderFeedText(attachment),
  }
}

const marked = new Marked()

// The HTML blocks a blank line doesn't end, by how they start. The others
// are <script>, <pre>, <style> and <textarea>, which end at their own tag.
const HTML_ENDS = new Map([
  ['!--', '-->'],
  ['?', '?>'],
  ['![CDATA[', ']]>'],
  ['!', '>'],
])

/**
 * The article as the `.md` twin carries it above the static view: `body`,
 * plus the end of a code fence or HTML block (a comment, a `<pre>`) it
 * leaves open, which would otherwise take the view in.
 *
 * The twin has two kinds of reader: most parse it as written, but our own
 * renderer first removes script, style and iframe blocks, which can open a
 * block (`~<style></style>~~` becomes a fence) or drop one. When the two
 * disagree about what is open, no one line suits both, so the twin carries
 * the text with those blocks already removed, as the post page shows it.
 *
 * Throws when that doesn't settle it: the added end completes a stray tag
 * and reopens a block, or the removal joins the pieces of another tag.
 */
export function articleForTwin(body: string): string {
  const stripped = stripDangerousBlocks(body)
  const end = openBlockEnd(stripped)
  const base = openBlockEnd(body) === end ? body : stripped
  const article = end === null ? base : `${base}\n${end}`
  const joinsTag = base !== body && stripDangerousBlocks(base) !== base
  if (
    joinsTag ||
    openBlockEnd(article) !== null ||
    openBlockEnd(stripDangerousBlocks(article)) !== null
  ) {
    throw new Error(
      'The attachment cannot follow this post: Markdown readers disagree about where its last block ends. Close every code fence and HTML tag in the post body.',
    )
  }
  return article
}

// The parser decides, by where it puts a paragraph added after the text. A
// block in a list or a quote ends with it.
function openBlockEnd(markdown: string): string | null {
  const last = marked.lexer(`${markdown}\n\n.`).at(-1)
  // Not indented code, which an unindented line always ends.
  if (last?.type === 'code') return /`{3,}|~{3,}/.exec(last.raw)![0]
  if (last?.type === 'html') {
    const start = /<(!--|\?|!\[CDATA\[|!|[a-z]+)/i.exec(last.raw)![1]
    return HTML_ENDS.get(start.toUpperCase()) ?? `</${start}>`
  }
  return null
}

/** One input or output, with its value in each example. */
interface Row {
  /** `Input 1`, `Output 2`: what the diagram points refer to. */
  ref: string
  name: string
  values: string[]
}

interface FallbackContent {
  title: string
  summary: string
  asOf: string
  assumptions: string[]
  ranges: string[]
  columns: string[]
  inputRows: Row[]
  outputRows: Row[]
  /** Whether the names alone don't tell the rows apart. */
  ambiguous: boolean
  points: string[]
  connections: string[]
}

// Both formats share this content. `text` makes author text safe for one
// format, so every author string must pass through it. Fixed wording must
// suit both.
function describe(
  attachment: InteractiveAttachment,
  text: (value: string) => string,
): FallbackContent {
  const { title, summary, asOf, assumptions, inputs, outputs, diagram, examples } = attachment
  const { nodes, edges }: AttachmentDiagram = diagram ?? { nodes: [], edges: [] }
  const named = (quantity: Quantity) => nameOf(quantity, text)
  return {
    title: text(title),
    summary: text(summary),
    asOf,
    assumptions: assumptions.map((assumption) => text(assumption)),
    ranges: inputs.map(
      (input) => `${named(input)}: ${input.min} to ${input.max}, in steps of ${input.step}`,
    ),
    columns: [
      'Quantity',
      ...examples.map((_, i) => `Example ${i + 1}${i === 0 ? ' (starting values)' : ''}`),
    ],
    inputRows: inputs.map((input, i) => ({
      ref: `Input ${i + 1}`,
      name: named(input),
      values: examples.map(({ xs }) => String(xs[i])),
    })),
    outputRows: outputs.map((output, i) => ({
      ref: `Output ${i + 1}`,
      name: named(output),
      values: examples.map(({ ys }) => formatScaled(ys[i], output.decimals)),
    })),
    ambiguous: isAmbiguous([...inputs, ...outputs]),
    // Different labels can read the same once made safe, so numbers say which
    // is meant. They come before any author text, which can't then imitate them.
    points: nodes.map(
      ({ label, output }, i) =>
        `Point ${i + 1} (output ${output + 1}): ${text(label)} shows ${named(outputs[output])}`,
    ),
    connections: edges.map(
      ({ from, to }) =>
        `From point ${from + 1} to point ${to + 1}: ${text(nodes[from].label)} to ${text(nodes[to].label)}`,
    ),
  }
}

interface Quantity {
  label: string
  unit: string
}

function nameOf({ label, unit }: Quantity, text: (value: string) => string): string {
  return `${text(label)} (${text(unit)})`
}

// Labels are unique only within the inputs or the outputs, and different ones
// can read the same. A label can also pose as a row number.
function isAmbiguous(quantities: Quantity[]): boolean {
  const names = quantities.map((quantity) => nameOf(quantity, inactiveText).normalize('NFKC'))
  const numbered = /^(?:in|out)put \d/i
  return new Set(names).size < names.length || names.some((name) => numbered.test(name))
}

// A host may add its own launch button to this section, so these must stay as
// they are: the opening tag, `<h3>Inputs</h3>` as the first h3, and the version
// in a <code> in a <p> that is the section's last child.
function renderHtml(content: FallbackContent, versionId: string): string {
  // Digest only: a colon in an id would need escaping in CSS selectors.
  const id = `tool-${versionId.slice('sha256:'.length)}`
  const list = (items: string[]) =>
    `<ul>\n${items.map((item) => `<li>${item}</li>`).join('\n')}\n</ul>`
  // A phone has no room for the numbers, so they show only when needed. The
  // theme keeps the names in view while the examples scroll.
  const tableRow = ({ ref, name, values }: Row) =>
    `<tr><th scope="row">${content.ambiguous ? `${ref}: ` : ''}${name}</th>${values.map((value) => `<td>${value}</td>`).join('')}</tr>`
  return [
    // The fixed wording is English. On a right-to-left page its ranges and
    // minus signs would otherwise be reordered.
    `<section class="tool-fallback" dir="ltr" aria-labelledby="${id}">`,
    `<h2 id="${id}">${content.title}</h2>`,
    `<p>${content.summary}</p>`,
    '<h3>Inputs</h3>',
    list(content.ranges),
    '<h3>Publisher examples</h3>',
    `<p>${NOTICE}</p>`,
    // The same scroll box renderMarkdown puts around a post's own tables.
    '<div class="table-scroll" role="region" aria-label="Publisher examples" tabindex="0"><table>',
    `<thead><tr>${content.columns.map((name) => `<th scope="col">${name}</th>`).join('')}</tr></thead>`,
    // Two bodies, so the theme can draw a line between inputs and outputs.
    '<tbody>',
    ...content.inputRows.map(tableRow),
    '</tbody>',
    '<tbody>',
    ...content.outputRows.map(tableRow),
    '</tbody>',
    '</table></div>',
    ...(content.points.length > 0 ? ['<h3>Diagram points</h3>', list(content.points)] : []),
    ...(content.connections.length > 0
      ? ['<h3>Diagram connections</h3>', list(content.connections)]
      : []),
    `<h3>Assumptions as of <time datetime="${content.asOf}">${content.asOf}</time></h3>`,
    list(content.assumptions),
    `<details class="tool-version"><summary>Version details</summary><code>${versionId}</code></details>`,
    '</section>\n',
  ].join('\n')
}

function renderMarkdown(content: FallbackContent, versionId: string): string {
  const list = (items: string[]) => items.map((item) => `- ${item}`).join('\n')
  const row = (cells: string[]) => `| ${cells.join(' | ')} |`
  const rule = content.columns.map(() => '---')
  // Always numbered: a program reading the file has no line between inputs and
  // outputs, and a right-to-left label must not start the row.
  const rows = [...content.inputRows, ...content.outputRows].map(({ ref, name, values }) => [
    `${ref}: ${name}`,
    ...values,
  ])
  return [
    `## ${content.title}`,
    content.summary,
    '### Inputs',
    list(content.ranges),
    '### Publisher examples',
    NOTICE,
    [content.columns, rule, ...rows].map(row).join('\n'),
    ...(content.points.length > 0 ? ['### Diagram points', list(content.points)] : []),
    ...(content.connections.length > 0
      ? ['### Diagram connections', list(content.connections)]
      : []),
    `### Assumptions as of ${content.asOf}`,
    list(content.assumptions),
    `Version ${versionId}`,
  ].join('\n\n')
}

function renderFeedText({ title, summary, asOf }: InteractiveAttachment): string {
  return `${inactiveText(title)} – ${inactiveText(summary)} (Publisher assumptions as of ${asOf})`
}

// Works on digits, so cents never pass through floating point division.
function formatScaled(value: number, decimals: number): string {
  if (decimals === 0) return String(value)
  const digits = String(Math.abs(value)).padStart(decimals + 1, '0')
  return `${value < 0 ? '-' : ''}${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`
}

// -----------------------------------------------------------------------------
// Author text
// -----------------------------------------------------------------------------

// Letters and marks of scripts that use zero-width joiners for ordinary spelling.
const JOINING_SCRIPTS = [
  'Arab',
  'Syrc',
  'Deva',
  'Beng',
  'Guru',
  'Gujr',
  'Orya',
  'Taml',
  'Telu',
  'Knda',
  'Mlym',
  'Sinh',
]
const JOINING = `[[${JOINING_SCRIPTS.map((name) => `\\p{sc=${name}}`).join('')}]&&[\\p{L}\\p{M}]]`

// The first group is kept as is: complete standard emoji, and a single joiner
// inside a word of those scripts. Everything else matched is invisible, unsafe
// in XML, or a leading mark that could merge with the markup before it.
// Built from a string because the `v` flag is newer than the compile target.
const INVISIBLE = new RegExp(
  [
    `(\\p{RGI_Emoji}|(?<=${JOINING})[\\u200c\\u200d](?=${JOINING}))`,
    '^\\p{M}',
    '[\\p{Cf}\\p{Default_Ignorable_Code_Point}\\p{Noncharacter_Code_Point}\\u2800]',
  ].join('|'),
  'gv',
)

// Some Markdown renderers and feed readers find links after escapes are resolved,
// and feed readers may treat plain text as HTML. Escaping alone does not stop that.
const ACTIVE = /<(?=[a-z!?/])|:(?=\/\/)|(?<=www)\.|@(?=[\w-])/gi

// ASCII punctuation except , ; ? % / and quotes, which have no meaning on their own.
const MARKDOWN_SYNTAX = /[\\`*_{}[\]()#+\-.!|<>&~^=$:@]/g

// bdi keeps right-to-left author text from reordering the numbers and labels around it.
function htmlText(value: string): string {
  return `<bdi>${escapeHtml(visibleText(value))}</bdi>`
}

function markdownText(value: string): string {
  return inactiveText(value).replace(MARKDOWN_SYNTAX, '\\$&')
}

function inactiveText(value: string): string {
  return visibleText(value).replace(ACTIVE, codePointName)
}

// Collapses spaces, which could otherwise start a code block or force a line break.
// String.trim would silently drop U+FEFF, so only real spaces are removed.
function visibleText(value: string): string {
  return value
    .replace(/\p{Zs}+/gu, ' ')
    .replace(/^ | $/g, '')
    .replace(INVISIBLE, (match, keep: string | undefined) => keep ?? codePointName(match))
}

function codePointName(char: string): string {
  return `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`
}
