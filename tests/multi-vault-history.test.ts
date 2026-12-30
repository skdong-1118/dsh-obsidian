import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsAccess } from '../src/fs-access.js'
import { setupAccess } from '../src/detect.js'
import { registerTools } from '../src/tools.js'

const execFileAsync = promisify(execFile)
const dirs: string[] = []

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function toolHost() {
  const tools = new Map<string, any>()
  const ctx = {
    logger: { warn: () => {} },
    tools: {
      register: (def: any) => {
        tools.set(def.name, def)
        return () => { tools.delete(def.name) }
      },
    },
  } as unknown as Context
  return {
    ctx,
    tools,
    call: (name: string, args: object = {}) => tools.get(name).execute(args, { signal: new AbortController().signal }),
  }
}

describe('Multi-vault routing', () => {
  it('routes tool calls across multiple configured vaults and emits per-vault obsidian:// links', async () => {
    const mainVault = await makeTempDir('vault-main-')
    const workVault = await makeTempDir('vault-work-')
    await writeFile(path.join(mainVault, 'home.md'), '# Main Home\n')
    await writeFile(path.join(workVault, 'sprint.md'), '# Work Sprint\n')

    const setup = await setupAccess(
      {
        vaultPath: mainVault,
        clientVaultName: 'Personal',
        vaults: [{ name: 'work', path: workVault, clientVaultName: 'WorkVault' }],
        useCli: false,
        excludeDirs: ['.obsidian', '.git', '.trash'],
        windowsCompatible: true,
      },
      { detectVaultRoot: async () => null, cliAvailable: async () => false },
    )

    try {
      expect(setup.registry?.isMultiVault).toBe(true)
      const host = toolHost()
      registerTools(host.ctx, setup.access, [], { registry: setup.registry, clientVaultName: setup.clientVaultName })

      const vaults = await host.call('obsidian_vaults_list')
      expect(vaults).toEqual([
        { name: 'Personal', path: mainVault, isDefault: true, clientVaultName: 'Personal' },
        { name: 'work', path: workVault, isDefault: false, clientVaultName: 'WorkVault' },
      ])

      // Default vault
      expect(await host.call('obsidian_list', {})).toEqual([{ path: 'home.md', title: 'home' }])
      // Secondary named vault
      expect(await host.call('obsidian_list', { vault: 'work' })).toEqual([{ path: 'sprint.md', title: 'sprint' }])

      // Write and read on secondary vault with per-vault obsidian:// deep link
      await host.call('obsidian_write', { vault: 'work', path: 'rfc.md', content: '# RFC\n' })
      const readTool = host.tools.get('obsidian_read')
      const readVal = await readTool.execute({ vault: 'work', path: 'rfc.md' }, { signal: new AbortController().signal })
      expect(readVal.content).toBe('# RFC\n')
      const rendered = readTool.output.render({ vault: 'work', path: 'rfc.md' }, readVal)
      expect(rendered[0].text).toContain('obsidian://open?vault=WorkVault&file=rfc.md')

      // Unknown vault rejected by enum validation and registry resolver
      await expect(host.call('obsidian_list', { vault: 'nonexistent' })).rejects.toThrow(/must be one of/)
      expect(() => setup.registry?.resolve('nonexistent')).toThrow(/Unknown vault/)
    } finally {
      setup.registry?.dispose()
    }
  })
})

describe('Compound metadata + full-text search', () => {
  it('filters by tag, frontmatter, and combined text + metadata queries', async () => {
    const vault = await makeTempDir('search-meta-')
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })
    await access.write('a.md', '---\nstatus: active\npriority: 1\ntags: [infra/samba]\n---\nSamba permissions note\n')
    await access.write('b.md', '---\nstatus: archived\npriority: 2\ntags: [infra/samba]\n---\nSamba old note\n')
    await access.write('c.md', '---\nstatus: active\npriority: 1\ntags: [app]\n---\nSamba client docs\n')

    // Combined text + tag + frontmatter (matches both frontmatter tag line and body line in a.md only)
    const combined = await access.search('Samba', { tag: '#infra', frontmatter: { status: 'active' } })
    expect([...new Set(combined.map((h) => h.path))]).toEqual(['a.md'])
    expect(combined.length).toBe(2)

    // Metadata-only query (empty query string)
    const metaOnly = await access.search('', { frontmatter: { priority: 1 } })
    expect(metaOnly.map((h) => h.path)).toEqual(['a.md', 'c.md'])

    // Nested tag prefix match
    const byTag = await access.search('', { tag: 'infra' })
    expect(byTag.map((h) => h.path)).toEqual(['a.md', 'b.md'])
  })
})

describe('Git version history (obsidian_vault_history)', () => {
  it('inspects status, log, diff, and historical note content safely', async () => {
    const vault = await makeTempDir('git-vault-')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: vault })
    await execFileAsync('git', ['config', 'user.email', 'dev@example.com'], { cwd: vault })
    await execFileAsync('git', ['config', 'user.name', 'Dev'], { cwd: vault })

    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: ['.git'] })
    await access.write('notes/doc.md', '# Doc\nVersion 1\n')
    await execFileAsync('git', ['add', '.'], { cwd: vault })
    await execFileAsync('git', ['commit', '-m', 'init doc'], { cwd: vault })

    // Simulate an uncommitted edit made over Samba
    await access.write('notes/doc.md', '# Doc\nVersion 2 (Windows edit)\n')

    const status = await access.gitHistory('status')
    expect(status.action).toBe('status')
    if (status.action === 'status') {
      expect(status.dirty).toBe(true)
      expect(status.files).toEqual([{ status: 'M', path: 'notes/doc.md' }])
    }

    const log = await access.gitHistory('log', { path: 'notes/doc.md' })
    expect(log.action).toBe('log')
    if (log.action === 'log') {
      expect(log.commits).toHaveLength(1)
      expect(log.commits[0].subject).toBe('init doc')
    }

    const diff = await access.gitHistory('diff', { path: 'notes/doc.md' })
    expect(diff.action).toBe('diff')
    if (diff.action === 'diff') {
      expect(diff.diff).toContain('-Version 1')
      expect(diff.diff).toContain('+Version 2 (Windows edit)')
    }

    const show = await access.gitHistory('show', { path: 'notes/doc.md', ref: 'HEAD' })
    expect(show).toEqual({
      action: 'show',
      ref: 'HEAD',
      path: 'notes/doc.md',
      content: '# Doc\nVersion 1\n',
    })

    // Rejects unsafe git refs and escaping paths
    await expect(access.gitHistory('show', { path: 'notes/doc.md', ref: '--evil' })).rejects.toThrow(/Invalid git ref/)
    await expect(access.gitHistory('show', { path: '../outside.md', ref: 'HEAD' })).rejects.toThrow(/escapes/)
  })

  it('reports clearly when the vault is not a Git repository', async () => {
    const vault = await makeTempDir('non-git-vault-')
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })
    await expect(access.gitHistory('status')).rejects.toThrow(/not a Git repository/)
  })
})
