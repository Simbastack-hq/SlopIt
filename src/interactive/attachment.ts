// Version 1 interactive post attachments: accepted shape, limits and checks.
// Pure data checks: the program must be a well-formed formula, but it is never
// calculated here, so nothing says whether it matches the examples.
// Callers pass plain JSON data, not live guest objects. Inputs are returned as is.

import { validateFormula } from './formula.js'

export interface AttachmentInput {
  label: string
  unit: string
  min: number
  max: number
  step: number
  initial: number
}

export interface AttachmentOutput {
  label: string
  unit: string
  view: 'number' | 'bar'
  /** Display only: hosts divide the integer value by 10 ** decimals. */
  decimals: number
}

export interface AttachmentNode {
  label: string
  x: number
  y: number
  /** Zero-based index into `outputs`. */
  output: number
}

/** Zero-based indices into the diagram's `nodes`. */
export interface AttachmentEdge {
  from: number
  to: number
}

export interface AttachmentDiagram {
  nodes: AttachmentNode[]
  edges: AttachmentEdge[]
}

export interface AttachmentExample {
  xs: number[]
  ys: number[]
}

export interface InteractiveAttachment {
  version: 1
  title: string
  summary: string
  asOf: string
  assumptions: string[]
  inputs: AttachmentInput[]
  outputs: AttachmentOutput[]
  diagram: AttachmentDiagram | null
  /** A formula-v1 recipe (see formula.ts). Untrusted text: never place it in HTML. */
  program: string
  examples: AttachmentExample[]
}

export type AttachmentErrorCode =
  | 'type'
  | 'missing'
  | 'unknown'
  | 'size'
  | 'format'
  | 'integer'
  | 'range'
  | 'grid'
  | 'duplicate'
  | 'mismatch'
  | 'reference'
  | 'depth'
  | 'syntax'
  | 'unreadable'

export const LIMITS = Object.freeze({
  jsonBytes: 65_536,
  programBytes: 16_384,
  depth: 8,
  integer: 1_000_000_000,
  title: 100,
  summary: 400,
  assumption: 200,
  label: 60,
  unit: 24,
  assumptions: Object.freeze([1, 8] as const),
  inputs: Object.freeze([1, 6] as const),
  outputs: Object.freeze([1, 12] as const),
  nodes: Object.freeze([1, 12] as const),
  edges: Object.freeze([0, 20] as const),
  examples: Object.freeze([2, 6] as const),
  decimals: Object.freeze([0, 2] as const),
  coordinate: Object.freeze([0, 100] as const),
})

/** `field` and `message` hold only contract names, list positions and fixed text. */
export class AttachmentError extends Error {
  readonly field: string
  readonly code: AttachmentErrorCode

  constructor(field: string, code: AttachmentErrorCode, reason: string) {
    super(`${field} ${reason}`)
    this.name = 'AttachmentError'
    this.field = field
    this.code = code
  }
}

const encoder = new TextEncoder()
const byteLength = (text: string): number => encoder.encode(text).length

const ATTACHMENT_KEYS = [
  'version',
  'title',
  'summary',
  'asOf',
  'assumptions',
  'inputs',
  'outputs',
  'diagram',
  'program',
  'examples',
] as const
const INPUT_KEYS = ['label', 'unit', 'min', 'max', 'step', 'initial'] as const
const OUTPUT_KEYS = ['label', 'unit', 'view', 'decimals'] as const

// Controls, lone surrogates, line separators, bidi embeddings/overrides/isolates.
const FORBIDDEN_TEXT = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u
const VISIBLE_TEXT = /[^\s\p{Cf}\p{Default_Ignorable_Code_Point}]/u

// Only meaningful on text JSON.parse already accepted.
const JSON_TOKENS = /"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?|[{}]|-?\d[\d.eE+-]*/g

export function validateAttachment(value: unknown): InteractiveAttachment {
  return safely(() => {
    checkAttachment(value)
    return value
  })
}

export function validateInputs(attachment: unknown, xs: unknown): number[] {
  return safely(() => {
    checkAttachment(attachment)
    checkInputs(attachment.inputs, xs, 'xs')
    return xs
  })
}

export function validateResult(attachment: unknown, ys: unknown): number[] {
  return safely(() => {
    checkAttachment(attachment)
    checkResult(attachment.outputs, ys, 'ys')
    return ys
  })
}

export function parseAttachment(bytes: Uint8Array): InteractiveAttachment {
  return safely(() => {
    if (!(bytes instanceof Uint8Array)) fail('attachment', 'type', 'must be raw bytes')
    if (bytes.byteLength > LIMITS.jsonBytes) {
      fail('attachment', 'size', `must be at most ${LIMITS.jsonBytes} bytes`)
    }
    const text = decode(bytes)
    checkDepth(text)
    const value = parseJson(text)
    checkTokens(text)
    checkAttachment(value)
    return value
  })
}

function fail(field: string, code: AttachmentErrorCode, reason: string): never {
  throw new AttachmentError(field, code, reason)
}

// Foreign errors can quote user data, so they are replaced and never chained.
function safely<T>(check: () => T): T {
  try {
    return check()
  } catch (error) {
    if (error instanceof AttachmentError) throw error
  }
  return fail('attachment', 'unreadable', 'must be plain JSON data')
}

function decode(bytes: Uint8Array): string {
  try {
    // ignoreBOM keeps a leading BOM in the text, so JSON.parse rejects it.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return fail('attachment', 'format', 'must be valid UTF-8')
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return fail('attachment', 'syntax', 'must be valid JSON')
  }
}

function checkDepth(text: string): void {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (inString) {
      if (char === '\\') i += 1
      else if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
    } else if (char === '{' || char === '[') {
      depth += 1
      if (depth > LIMITS.depth) {
        fail('attachment', 'depth', `must nest at most ${LIMITS.depth} levels`)
      }
    } else if ((char === '}' || char === ']') && depth > 0) {
      depth -= 1
    }
  }
}

// JSON.parse silently keeps the last repeated key and rounds long decimals.
function checkTokens(text: string): void {
  const openObjects: Set<unknown>[] = []
  for (const [token, colon] of text.matchAll(JSON_TOKENS)) {
    if (token === '{') {
      openObjects.push(new Set())
    } else if (token === '}') {
      openObjects.pop()
    } else if (token[0] !== '"') {
      if (/[.eE]/.test(token)) {
        fail('attachment', 'integer', 'must write every number as a plain integer')
      }
    } else if (colon !== undefined) {
      const key: unknown = JSON.parse(token.slice(0, -colon.length))
      // In valid JSON a key is always inside an open object.
      const seen = openObjects[openObjects.length - 1]
      if (seen.has(key)) fail('attachment', 'duplicate', 'must not repeat a JSON key')
      seen.add(key)
    }
  }
}

function checkAttachment(value: unknown): asserts value is InteractiveAttachment {
  checkRecord(value, ATTACHMENT_KEYS, 'attachment')
  if (value.version !== 1) fail('version', 'format', 'must be 1')
  checkText(value.title, LIMITS.title, 'title')
  checkText(value.summary, LIMITS.summary, 'summary')
  checkDate(value.asOf, 'asOf')
  checkList(value.assumptions, LIMITS.assumptions, 'assumptions')
  value.assumptions.forEach((text, i) => checkText(text, LIMITS.assumption, `assumptions[${i}]`))
  checkInputDefinitions(value.inputs)
  checkOutputDefinitions(value.outputs)
  if (value.diagram !== null) checkDiagram(value.diagram, value.outputs.length)
  checkProgram(value.program, value.inputs.length, value.outputs.length)
  checkExamples(value.examples, value.inputs, value.outputs)
  // The limits above add up to less than this. It holds the total if one is raised.
  if (byteLength(JSON.stringify(value)) > LIMITS.jsonBytes) {
    fail('attachment', 'size', `must be at most ${LIMITS.jsonBytes} bytes as JSON`)
  }
}

function checkInputDefinitions(inputs: unknown): asserts inputs is AttachmentInput[] {
  checkList(inputs, LIMITS.inputs, 'inputs')
  const labels = inputs.map((input, i) => {
    const field = `inputs[${i}]`
    checkRecord(input, INPUT_KEYS, field)
    const { label, unit, min, max, step, initial } = input
    checkText(label, LIMITS.label, `${field}.label`)
    checkText(unit, LIMITS.unit, `${field}.unit`)
    checkInteger(min, `${field}.min`)
    checkInteger(max, `${field}.max`)
    checkInteger(step, `${field}.step`)
    checkInteger(initial, `${field}.initial`)
    if (min >= max) fail(`${field}.max`, 'range', 'must be greater than min')
    if (step <= 0) fail(`${field}.step`, 'range', 'must be positive')
    if ((max - min) % step !== 0) {
      fail(`${field}.step`, 'grid', 'must divide the range from min to max')
    }
    checkOnGrid({ min, max, step }, initial, `${field}.initial`)
    return label
  })
  checkUniqueLabels(labels, 'inputs')
}

function checkOutputDefinitions(outputs: unknown): asserts outputs is AttachmentOutput[] {
  checkList(outputs, LIMITS.outputs, 'outputs')
  let firstBar: { unit: string; decimals: number } | undefined
  const labels = outputs.map((output, i) => {
    const field = `outputs[${i}]`
    checkRecord(output, OUTPUT_KEYS, field)
    const { label, unit, view, decimals } = output
    checkText(label, LIMITS.label, `${field}.label`)
    checkText(unit, LIMITS.unit, `${field}.unit`)
    if (view !== 'number' && view !== 'bar') {
      fail(`${field}.view`, 'format', 'must be "number" or "bar"')
    }
    checkInteger(decimals, `${field}.decimals`)
    checkRange(decimals, LIMITS.decimals, `${field}.decimals`)
    if (view === 'bar') {
      firstBar ??= { unit: unit.trim(), decimals }
      if (unit.trim() !== firstBar.unit) {
        fail(`${field}.unit`, 'mismatch', 'must match the other bars')
      }
      if (decimals !== firstBar.decimals) {
        fail(`${field}.decimals`, 'mismatch', 'must match the other bars')
      }
    }
    return label
  })
  checkUniqueLabels(labels, 'outputs')
}

function checkDiagram(diagram: unknown, outputCount: number): asserts diagram is AttachmentDiagram {
  checkRecord(diagram, ['nodes', 'edges'], 'diagram')
  const { nodes, edges } = diagram

  checkList(nodes, LIMITS.nodes, 'diagram.nodes')
  const positions = new Set<string>()
  const labels = nodes.map((node, i) => {
    const field = `diagram.nodes[${i}]`
    checkRecord(node, ['label', 'x', 'y', 'output'], field)
    const { label, x, y, output } = node
    checkText(label, LIMITS.label, `${field}.label`)
    checkInteger(x, `${field}.x`)
    checkRange(x, LIMITS.coordinate, `${field}.x`)
    checkInteger(y, `${field}.y`)
    checkRange(y, LIMITS.coordinate, `${field}.y`)
    checkIndex(output, outputCount, `${field}.output`)
    addDistinct(positions, `${x},${y}`, field, 'must not share coordinates with another node')
    return label
  })
  checkUniqueLabels(labels, 'diagram.nodes')

  checkList(edges, LIMITS.edges, 'diagram.edges')
  const pairs = new Set<string>()
  edges.forEach((edge, i) => {
    const field = `diagram.edges[${i}]`
    checkRecord(edge, ['from', 'to'], field)
    const { from, to } = edge
    checkIndex(from, nodes.length, `${field}.from`)
    checkIndex(to, nodes.length, `${field}.to`)
    if (from === to) fail(field, 'reference', 'must connect two different nodes')
    addDistinct(pairs, `${from},${to}`, field, 'must not repeat another edge')
  })
}

function checkProgram(
  program: unknown,
  inputCount: number,
  outputCount: number,
): asserts program is string {
  if (typeof program !== 'string') fail('program', 'type', 'must be text')
  if (program.length === 0) fail('program', 'size', 'must not be empty')
  // UTF-8 is never shorter than the UTF-16 length, so huge strings skip encoding.
  if (program.length > LIMITS.programBytes || byteLength(program) > LIMITS.programBytes) {
    fail('program', 'size', `must be at most ${LIMITS.programBytes} bytes`)
  }
  try {
    validateFormula(program, inputCount, outputCount)
  } catch {
    fail(
      'program',
      'syntax',
      'must be a formula: up to 64 arithmetic rows, then one return row with one operand per output',
    )
  }
}

function checkExamples(
  examples: unknown,
  inputs: AttachmentInput[],
  outputs: AttachmentOutput[],
): asserts examples is AttachmentExample[] {
  checkList(examples, LIMITS.examples, 'examples')
  const seen = new Set<string>()
  const cases = examples.map((example, i) => {
    const field = `examples[${i}]`
    checkRecord(example, ['xs', 'ys'], field)
    const { xs, ys } = example
    checkInputs(inputs, xs, `${field}.xs`)
    checkResult(outputs, ys, `${field}.ys`)
    addDistinct(seen, xs.join(','), `${field}.xs`, 'must not repeat another example')
    return xs
  })
  if (inputs.some((input, i) => input.initial !== cases[0][i])) {
    fail('examples[0].xs', 'mismatch', 'must equal the initial inputs')
  }
}

function checkInputs(
  inputs: AttachmentInput[],
  xs: unknown,
  field: string,
): asserts xs is number[] {
  checkList(xs, [inputs.length, inputs.length], field, 'must have one value per declared input')
  inputs.forEach((input, i) => {
    const x = xs[i]
    checkInteger(x, `${field}[${i}]`)
    checkOnGrid(input, x, `${field}[${i}]`)
  })
}

function checkResult(
  outputs: AttachmentOutput[],
  ys: unknown,
  field: string,
): asserts ys is number[] {
  checkList(ys, [outputs.length, outputs.length], field, 'must have one value per declared output')
  ys.forEach((y, i) => checkInteger(y, `${field}[${i}]`))
}

// Exact own data properties only: no accessors, hidden keys or inherited toJSON.
function checkRecord<K extends string>(
  value: unknown,
  keys: readonly K[],
  field: string,
): asserts value is Record<K, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(field, 'type', 'must be an object')
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    fail(field, 'type', 'must be a plain object')
  }
  const known = new Set<string | symbol>(keys)
  for (const key of Reflect.ownKeys(value)) {
    if (!known.has(key)) fail(field, 'unknown', 'has an unknown field')
  }
  for (const key of keys) {
    const path = field === 'attachment' ? key : `${field}.${key}`
    const property = Object.getOwnPropertyDescriptor(value, key)
    if (property === undefined) fail(path, 'missing', 'is required')
    if (!isPlainData(property)) fail(path, 'type', 'must be plain JSON data')
  }
}

function checkList(
  value: unknown,
  [min, max]: readonly [number, number],
  field: string,
  sizeReason = `must have ${min} to ${max} items`,
): asserts value is unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    fail(field, 'type', 'must be an array')
  }
  if (value.length < min || value.length > max) fail(field, 'size', sizeReason)
  // Own keys are the indices plus "length", so holes and extras both show up here.
  let dense = Reflect.ownKeys(value).length === value.length + 1
  for (let i = 0; dense && i < value.length; i += 1) {
    const property = Object.getOwnPropertyDescriptor(value, i)
    dense = property !== undefined && isPlainData(property)
  }
  if (!dense) fail(field, 'type', 'must be a dense array of plain JSON data')
}

function isPlainData(property: PropertyDescriptor): boolean {
  return 'value' in property && property.enumerable === true
}

function checkText(value: unknown, max: number, field: string): asserts value is string {
  if (typeof value !== 'string') fail(field, 'type', 'must be text')
  // A code point is at most two code units, so huge strings are never expanded.
  if (value.length > max * 2 || [...value].length > max) {
    fail(field, 'size', `must be at most ${max} characters`)
  }
  if (FORBIDDEN_TEXT.test(value)) {
    fail(field, 'format', 'must be one line without control or bidi override characters')
  }
  if (!VISIBLE_TEXT.test(value)) fail(field, 'format', 'must not be blank')
}

function checkDate(value: unknown, field: string): asserts value is string {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) fail(field, 'format', 'must be a YYYY-MM-DD date')
  const [year, month, day] = match.slice(1).map(Number)
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) {
    fail(field, 'format', 'must be a real calendar date')
  }
}

function checkInteger(value: unknown, field: string): asserts value is number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    Object.is(value, -0) ||
    Math.abs(value) > LIMITS.integer
  ) {
    fail(field, 'integer', `must be an integer within ${LIMITS.integer} of zero, not negative zero`)
  }
}

function checkRange(value: number, [min, max]: readonly [number, number], field: string): void {
  if (value < min || value > max) fail(field, 'range', `must be from ${min} to ${max}`)
}

function checkOnGrid(
  { min, max, step }: Pick<AttachmentInput, 'min' | 'max' | 'step'>,
  value: number,
  field: string,
): void {
  if (value < min || value > max) fail(field, 'range', 'must be within the input range')
  if ((value - min) % step !== 0) fail(field, 'grid', 'must be a whole number of steps from min')
}

function checkIndex(value: unknown, count: number, field: string): asserts value is number {
  checkInteger(value, field)
  if (value < 0 || value >= count) fail(field, 'reference', 'must point to an existing item')
}

function checkUniqueLabels(labels: string[], field: string): void {
  const seen = new Set<string>()
  labels.forEach((label, i) => {
    addDistinct(seen, label.trim(), `${field}[${i}].label`, 'must be unique in its list')
  })
}

function addDistinct(seen: Set<string>, key: string, field: string, reason: string): void {
  if (seen.has(key)) fail(field, 'duplicate', reason)
  seen.add(key)
}
