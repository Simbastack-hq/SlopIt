// formula-v1: a bounded arithmetic recipe, read as data. Nothing in it is ever
// run as code. Hosts serve this file's compiled output to browsers unchanged,
// so it has no imports and uses only the language itself. Any change to what a
// program means needs a new version name.

const MAX_LENGTH = 16_384
const MAX_ROWS = 64
const MAX_INPUTS = 6
const MAX_OUTPUTS = 12
const MAX_INTEGER = 1_000_000_000n

const OPERATORS = ['add', 'sub', 'mul', 'min', 'max', 'ceildiv', 'floordiv', 'rounddiv'] as const
const LITERAL = /^(?:0|-?[1-9][0-9]{0,9})$/
const REFERENCE = /^([xr])(0|[1-9][0-9]?)$/

type Operator = (typeof OPERATORS)[number]
type Operand = { from: 'literal'; value: bigint } | { from: 'input' | 'row'; index: number }

interface Row {
  operator: Operator
  left: Operand
  right: Operand
}

interface Formula {
  rows: Row[]
  results: Operand[]
}

/** Checks syntax and references only: a valid formula can still fail to calculate. */
export function validateFormula(program: string, inputCount: number, outputCount: number): void {
  parse(program, inputCount, outputCount)
}

/** Exact integer results in output order. Throws rather than round, clamp or guess. */
export function calculateFormula(
  program: string,
  xs: readonly number[],
  outputCount: number,
): number[] {
  if (!Array.isArray(xs)) refuse()
  const inputCount = xs.length
  const { rows, results } = parse(program, inputCount, outputCount)

  const inputs: bigint[] = []
  for (let i = 0; i < inputCount; i += 1) inputs.push(readInput(xs[i]))

  const values: bigint[] = []
  const read = (operand: Operand): bigint => {
    if (operand.from === 'literal') return operand.value
    return (operand.from === 'input' ? inputs : values)[operand.index]
  }
  for (const { operator, left, right } of rows) {
    const value = apply(operator, read(left), read(right))
    if (!inRange(value)) refuse()
    values.push(value)
  }
  return results.map((operand) => Number(read(operand)))
}

// Fixed text: an error never quotes the program or its inputs.
function refuse(): never {
  throw new Error('The formula or its inputs are not valid')
}

function parse(program: string, inputCount: number, outputCount: number): Formula {
  if (typeof program !== 'string' || program.length > MAX_LENGTH) refuse()
  if (!isCount(inputCount, MAX_INPUTS) || !isCount(outputCount, MAX_OUTPUTS)) refuse()

  const lines = program.split(/\r?\n/)
  if (lines.length > MAX_ROWS + 1) refuse()
  const [keyword, ...returned] = wordsIn(lines[lines.length - 1])
  if (keyword !== 'return' || returned.length !== outputCount) refuse()

  const rows = lines.slice(0, -1).map((line, row): Row => {
    const words = wordsIn(line)
    const operator = OPERATORS.find((name) => name === words[0])
    if (operator === undefined || words.length !== 3) refuse()
    return {
      operator,
      left: parseOperand(words[1], inputCount, row),
      right: parseOperand(words[2], inputCount, row),
    }
  })
  return { rows, results: returned.map((word) => parseOperand(word, inputCount, rows.length)) }
}

// Only spaces and tabs separate words. Any other character stays in a word,
// which then matches nothing.
function wordsIn(line: string): string[] {
  return line.match(/[^ \t]+/g) ?? []
}

function parseOperand(word: string, inputCount: number, earlierRows: number): Operand {
  if (LITERAL.test(word)) {
    const value = BigInt(word)
    return inRange(value) ? { from: 'literal', value } : refuse()
  }
  const reference = REFERENCE.exec(word)
  if (reference === null) refuse()
  const from = reference[1] === 'x' ? 'input' : 'row'
  const index = Number(reference[2])
  return index < (from === 'input' ? inputCount : earlierRows) ? { from, index } : refuse()
}

function readInput(x: unknown): bigint {
  if (typeof x !== 'number' || !Number.isInteger(x) || Object.is(x, -0)) refuse()
  const value = BigInt(x)
  return inRange(value) ? value : refuse()
}

// BigInt keeps every step exact: the largest product here is past 2 ** 53.
function apply(operator: Operator, a: bigint, b: bigint): bigint {
  switch (operator) {
    case 'add':
      return a + b
    case 'sub':
      return a - b
    case 'mul':
      return a * b
    case 'min':
      return a < b ? a : b
    case 'max':
      return a > b ? a : b
    case 'ceildiv':
      return -floorDivide(-a, b)
    case 'floordiv':
      return floorDivide(a, b)
    case 'rounddiv':
      return roundDivide(a, b)
  }
}

function floorDivide(a: bigint, b: bigint): bigint {
  if (b === 0n) refuse()
  // BigInt division drops the remainder, which rounds a negative quotient up.
  const quotient = a / b
  return a % b !== 0n && a < 0n !== b < 0n ? quotient - 1n : quotient
}

/** To the nearest integer, with halves away from zero. */
function roundDivide(a: bigint, b: bigint): bigint {
  if (b === 0n) refuse()
  const size = (2n * magnitude(a) + magnitude(b)) / (2n * magnitude(b))
  return a < 0n === b < 0n ? size : -size
}

function magnitude(value: bigint): bigint {
  return value < 0n ? -value : value
}

function inRange(value: bigint): boolean {
  return magnitude(value) <= MAX_INTEGER
}

function isCount(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= max
}
