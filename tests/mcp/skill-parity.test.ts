import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createStore, type Store } from '../../src/db/store.js'
import { createRenderer } from '../../src/rendering/generator.js'
import { createMcpServer } from '../../src/mcp/server.js'
import { generateSkillFile } from '../../src/skill.js'

const DRAFTS = {
  versions: { engine: 'engine-1', renderer: 'renderer-1', fallback: 'fallback-1' },
  maxBytes: 1_000,
  maxDraftsPerPost: 1,
  authority: () => null,
}

describe('SKILL.md ↔ MCP tools parity', () => {
  let dir: string
  let store: Store

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'slopit-skill-parity-'))
    store = createStore({ dbPath: join(dir, 'test.db') })
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['by default', false],
    ['with interactive drafts', true],
  ])('every registered MCP tool is documented in the SKILL.md MCP section, %s', async (_, on) => {
    const renderer = createRenderer({
      store,
      outputDir: join(dir, 'out'),
      baseUrl: 'https://b.example',
    })
    const server = createMcpServer({
      store,
      rendererFor: () => renderer,
      baseUrl: 'https://api.example',
      ...(on && { interactiveDrafts: DRAFTS }),
    })
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    await server.connect(serverT)
    const client = new Client({ name: 'test', version: '0' }, {})
    await client.connect(clientT)

    const { tools } = await client.listTools()
    const skill = generateSkillFile({ baseUrl: 'https://api.example', interactiveDrafts: on })
    for (const tool of tools) {
      expect(skill, `SKILL.md missing MCP tool: ${tool.name}`).toContain(tool.name)
    }
    expect(skill).toContain('## MCP tools')

    await client.close()
    await server.close()
  })
})
