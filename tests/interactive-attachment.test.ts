import { describe, expect, it } from 'vitest'
import {
  AttachmentError,
  parseAttachment,
  validateAttachment,
  type InteractiveAttachment,
} from '../src/interactive/attachment.js'
import { calculateFormula, validateFormula } from '../src/interactive/formula.js'

// Synthetic. Steps count from min, so the grid is 1, 4, 7, 10.
const ATTACHMENT = {
  version: 1,
  title: 'Trip cost',
  summary: 'Multiplies nights by a made-up nightly rate.',
  asOf: '2026-01-15',
  assumptions: ['Every night costs the same.'],
  inputs: [{ label: 'Nights', unit: 'nights', min: 1, max: 10, step: 3, initial: 4 }],
  outputs: [{ label: 'Total', unit: 'USD', view: 'number', decimals: 0 }],
  diagram: {
    nodes: [
      { label: 'Stay', x: 0, y: 0, output: 0 },
      { label: 'Bill', x: 100, y: 0, output: 0 },
    ],
    edges: [{ from: 0, to: 1 }],
  },
  program: 'mul x0 100\nreturn r0',
  examples: [
    { xs: [4], ys: [400] },
    { xs: [10], ys: [1000] },
  ],
} satisfies InteractiveAttachment

type Draft = typeof ATTACHMENT

const changed = (change: (draft: Draft) => void): Draft => {
  const draft = structuredClone(ATTACHMENT)
  change(draft)
  return draft
}
const bytes = (text: string) => new TextEncoder().encode(text)

/** The refused field and why, or 'accepted'. */
function outcome(run: () => unknown): string {
  try {
    run()
    return 'accepted'
  } catch (error) {
    if (error instanceof AttachmentError) return `${error.field} ${error.code}`
    throw error
  }
}

describe('interactive attachment validation', () => {
  it('accepts the fixture every refusal below starts from', () => {
    expect(parseAttachment(bytes(JSON.stringify(ATTACHMENT)))).toEqual(ATTACHMENT)
  })

  it.each<[string, (draft: Draft) => void, string]>([
    ['a step that misses max', (a) => (a.inputs[0].step = 4), 'inputs[0].step grid'],
    ['a start between steps', (a) => (a.inputs[0].initial = 5), 'inputs[0].initial grid'],
    ['an example off the grid', (a) => (a.examples[1].xs = [6]), 'examples[1].xs[0] grid'],
    ['a first example not at the start', (a) => a.examples.reverse(), 'examples[0].xs mismatch'],
    ['a repeated example', (a) => (a.examples[1].xs = [4]), 'examples[1].xs duplicate'],
    ['an example missing a result', (a) => (a.examples[1].ys = []), 'examples[1].ys size'],
    ['a fractional result', (a) => (a.examples[1].ys = [1.5]), 'examples[1].ys[0] integer'],
    ['a NaN result', (a) => (a.examples[1].ys = [NaN]), 'examples[1].ys[0] integer'],
    ['a negative zero', (a) => (a.examples[1].ys = [-0]), 'examples[1].ys[0] integer'],
    ['a result over 1e9', (a) => (a.examples[1].ys = [1e9 + 1]), 'examples[1].ys[0] integer'],
    ['a result under -1e9', (a) => (a.examples[1].ys = [-1e9 - 1]), 'examples[1].ys[0] integer'],
    [
      'a node for no output',
      (a) => (a.diagram.nodes[0].output = 1),
      'diagram.nodes[0].output reference',
    ],
    ['an edge to no node', (a) => (a.diagram.edges[0].to = 2), 'diagram.edges[0].to reference'],
    ['a self-edge', (a) => (a.diagram.edges[0].to = 0), 'diagram.edges[0] reference'],
  ])('refuses %s', (_, change, refusal) => {
    expect(outcome(() => validateAttachment(changed(change)))).toBe(refusal)
  })

  it.each([1e9, -1e9])('accepts a result at the limit: %d', (y) => {
    const draft = changed((a) => (a.examples[1].ys = [y]))
    expect(outcome(() => validateAttachment(draft))).toBe('accepted')
  })

  const withProgram = (program: string) =>
    outcome(() => validateAttachment(changed((a) => (a.program = program))))

  it('limits the program and the whole attachment by their UTF-8 bytes', () => {
    expect(withProgram('return x0'.padEnd(16_384))).toBe('accepted')
    expect(withProgram('return x0'.padEnd(16_385))).toBe('program size')
    expect(withProgram('é'.repeat(8_192))).toBe('program syntax')
    expect(withProgram('é'.repeat(8_193))).toBe('program size')

    const parsePadded = (size: number) =>
      outcome(() => parseAttachment(bytes(JSON.stringify(ATTACHMENT).padEnd(size))))
    expect(parsePadded(65_536)).toBe('accepted')
    expect(parsePadded(65_537)).toBe('attachment size')
  })

  const addRows = (count: number) => 'add x0 1\n'.repeat(count)

  it.each([
    ['no arithmetic', 'return -1000000000'],
    ['CRLF, tabs and outer spaces', ' \tadd\tx0  -1 \r\n return r0\t'],
    ['64 rows, returning the last', `${addRows(64)}return r63`],
  ])('accepts a formula with %s', (_, program) => {
    expect(withProgram(program)).toBe('accepted')
  })

  // The attachment declares one input and one output.
  it.each([
    ['JavaScript', 'function calculate(xs) { return xs }'],
    ['an unknown operator', 'constructor x0 1\nreturn r0'],
    ['a missing operand', 'add x0\nreturn r0'],
    ['an extra operand', 'add x0 1 2\nreturn r0'],
    ['no return', 'add x0 1'],
    ['two returns', 'return x0\nreturn x0'],
    ['too few results', 'return'],
    ['too many results', 'return x0 x0'],
    ['a blank last line', 'return x0\n'],
    ['a lone carriage return', 'add x0 1\rreturn r0'],
    ['a no-break space', 'return\u00a0x0'],
    ['65 rows', `${addRows(65)}return r0`],
    ['an undeclared input', 'return x1'],
    ['a row that uses itself', 'add r0 1\nreturn r0'],
    ['a padded reference', 'add x0 1\nreturn r00'],
    ['a plus sign', 'return +1'],
    ['a leading zero', 'return 01'],
    ['a negative zero', 'return -0'],
    ['a decimal', 'return 1.0'],
    ['a literal past the limit', 'return 1000000001'],
  ])('refuses a formula with %s', (_, program) => {
    expect(withProgram(program)).toBe('program syntax')
  })

  it('stops at eight levels of nesting, not counting brackets in text', () => {
    const nested = (levels: number) =>
      outcome(() => parseAttachment(bytes('['.repeat(levels) + ']'.repeat(levels))))
    expect(nested(9)).toBe('attachment depth')
    expect(nested(8)).toBe('attachment type') // deep enough to reach the shape check
    const brackets = changed((a) => (a.title = `\\"${'[{'.repeat(20)}`))
    expect(parseAttachment(bytes(JSON.stringify(brackets)))).toEqual(brackets)
  })

  it('refuses JSON that parsing would quietly repair', () => {
    const json = JSON.stringify(ATTACHMENT)
    const parse = (text: string) => outcome(() => parseAttachment(bytes(text)))
    expect(parse(json.replace('{', '{"t\\u0069tle":"first",'))).toBe('attachment duplicate')
    expect(parse(json.replace('[1000]', '[1000.00000000000000000001]'))).toBe('attachment integer')
  })
})

describe('formula calculation', () => {
  it.each([
    ['add', 7, -2, 5],
    ['sub', -7, 2, -9],
    ['mul', -7, 2, -14],
    ['min', -7, 2, -7],
    ['max', -7, 2, 2],
    ['ceildiv', 7, 2, 4],
    ['ceildiv', -7, 2, -3],
    ['ceildiv', -7, -2, 4],
    ['ceildiv', -1, 2, 0], // not negative zero
    ['ceildiv', 6, 2, 3],
    ['floordiv', 7, 2, 3],
    ['floordiv', 7, -2, -4],
    ['floordiv', -7, -2, 3],
    ['floordiv', -6, 2, -3],
    ['rounddiv', 5, 2, 3],
    ['rounddiv', -5, 2, -3],
    ['rounddiv', -5, -2, 3],
    ['rounddiv', 4, 3, 1],
    ['rounddiv', 5, -3, -2],
  ])('%s %d %d is %d', (operator, a, b, result) => {
    expect(calculateFormula(`${operator} x0 x1\nreturn r0`, [a, b], 1)).toEqual([result])
  })

  it('chains rows and returns literals, inputs and rows in output order', () => {
    const program = 'ceildiv x0 6\nmul r0 30000\nrounddiv r1 x0\nreturn r2 x0 -5 r1'
    expect(calculateFormula(program, [7], 4)).toEqual([8571, 7, -5, 60000])
  })

  it.each([
    ['ceildiv by zero', 'ceildiv 1 x0\nreturn 1', 0],
    ['floordiv by zero', 'floordiv 1 x0\nreturn 1', 0],
    ['rounddiv by zero', 'rounddiv 1 x0\nreturn 1', 0],
    ['a result one past the limit', 'add x0 1\nreturn r0', 1e9],
    ['a step past the limit that later steps undo', 'mul x0 x0\nfloordiv r0 x0\nreturn r1', 1e9],
  ])('fails on %s, though the formula is well formed', (_, program, x) => {
    expect(() => validateFormula(program, 1, 1)).not.toThrow()
    expect(() => calculateFormula(program, [x], 1)).toThrow()
  })

  it.each([1.5, -0, NaN, 1e9 + 1, '1'])('refuses the input %j', (x) => {
    expect(() => calculateFormula('return x0', [x as number], 1)).toThrow()
  })
})
