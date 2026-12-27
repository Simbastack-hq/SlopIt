import { describe, expect, it } from 'vitest'
import { generateShortId, generateSlug } from '../src/ids.js'

describe('generateShortId', () => {
  const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'

  it('is 8 chars from an alphabet without the ambiguous I, l, o, 0, 1', () => {
    for (let i = 0; i < 200; i++) {
      expect(generateShortId()).toMatch(new RegExp(`^[${ALPHABET}]{8}$`))
    }
  })

  it('returns different values on repeated calls', () => {
    const ids = new Set<string>()
    for (let i = 0; i < 100; i++) {
      ids.add(generateShortId())
    }
    expect(ids.size).toBeGreaterThan(95)
  })
})

describe('generateSlug', () => {
  it('lowercases, hyphenates and strips punctuation', () => {
    expect(generateSlug('Why AI Slop is the Future!')).toBe('why-ai-slop-is-the-future')
    expect(generateSlug('AI & the Creator Economy')).toBe('ai-the-creator-economy')
  })

  it('collapses multiple separators into one hyphen', () => {
    expect(generateSlug('hello   world---foo')).toBe('hello-world-foo')
  })

  it('trims leading and trailing hyphens', () => {
    expect(generateSlug('!!!hello')).toBe('hello')
    expect(generateSlug('hello!!!')).toBe('hello')
    expect(generateSlug('---hello---')).toBe('hello')
  })

  it('strips diacritics (NFKD normalize + combining marks)', () => {
    expect(generateSlug('Café résumé')).toBe('cafe-resume')
    expect(generateSlug('naïve')).toBe('naive')
  })

  it('returns empty string for titles with no slug-compatible characters', () => {
    expect(generateSlug('!!!')).toBe('')
    expect(generateSlug('   ')).toBe('')
    expect(generateSlug('日本語のタイトル')).toBe('')
  })

  it('truncates to 100 chars and re-trims trailing hyphen', () => {
    const long = 'a'.repeat(200)
    expect(generateSlug(long)).toHaveLength(100)

    const longBoundary = 'a'.repeat(99) + '-' + 'b'.repeat(50)
    const result = generateSlug(longBoundary)
    expect(result.endsWith('-')).toBe(false)
  })
})
