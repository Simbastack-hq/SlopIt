import { describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/db/store.js'
import { generateApiKey } from '../src/auth/api-key.js'

describe('createStore', () => {
  it('applies every migration once and none again on re-open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slopit-'))
    const path = join(dir, 'test.db')
    const migrations = readdirSync(new URL('../src/db/migrations', import.meta.url))
      .filter((f) => f.endsWith('.sql'))
      .sort()
    const applied = (store: ReturnType<typeof createStore>) =>
      store.db.prepare('SELECT filename FROM schema_migrations ORDER BY filename').pluck().all()

    const first = createStore({ dbPath: path })
    expect(applied(first)).toEqual(migrations)
    first.close()

    const second = createStore({ dbPath: path })
    expect(applied(second)).toEqual(migrations)

    second.close()
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('api-key', () => {
  // The key body must be alphanumeric only (no `-` or `_`) — those chars
  // are visually ambiguous next to the `-----` separators in the
  // onboarding credential block and silently truncated by consumers.
  // The full body is checked, not just the trailing position, because the
  // alphabet is constrained at the source — there is no scenario where
  // any position should be punctuation.
  it('produces keys whose body is alphanumeric only', () => {
    for (let i = 0; i < 1000; i++) {
      const key = generateApiKey()
      const body = key.slice('sk_slop_'.length)
      expect(body).toMatch(/^[A-Za-z0-9]+$/)
      expect(body).toHaveLength(32)
    }
  })
})
