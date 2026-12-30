import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsAccess } from '../src/fs-access.js'
import { setupAccess } from '../src/detect.js'
import { registerTools } from '../src/tools.js'
import { queryBaseDocument } from '../src/obsidian/bases-engine.js'

const dirs: string[] = []
const disposables: Array<() => void> = []

afterEach(async () => {
  while (disposables.length) disposables.pop()!()
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function makeHost() {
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

describe('Precision per-directory watcher & low-memory index', () => {
  it('watches only non-excluded directories (skipping .git and .obsidian)', async () => {
    const vault = await makeTempDir('watch-precision-')
    await mkdir(path.join(vault, '.git', 'objects', 'ab'), { recursive: true })
    await mkdir(path.join(vault, '.obsidian', 'plugins', 'demo'), { recursive: true })
    await mkdir(path.join(vault, 'notes'), { recursive: true })
    await writeFile(path.join(vault, 'notes', 'a.md'), '# A\n')

    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: ['.obsidian', '.git', '.trash'] }, { watch: true })
    disposables.push(() => access.dispose())

    await access.index.ensureFresh()
    const stats = access.index.getStats()
    expect(stats.watcherActive).toBe(true)
    // Only vault root and notes/ should be watched — NOT .git/* or .obsidian/*
    expect(stats.watchedDirs).toBe(2)
  })
})

describe('Samba health diagnostics & compatibility audit', () => {
  it('audits invalid Windows filenames, external symlinks, mixed line endings, and Samba noise', async () => {
    if (process.platform === 'win32') return
    const vault = await makeTempDir('health-audit-')
    const outside = await makeTempDir('health-outside-')
    await writeFile(path.join(outside, 'secret.md'), 'secret')

    await writeFile(path.join(vault, 'good.md'), '# Good\nClean LF\n')
    await writeFile(path.join(vault, 'mixed.md'), 'Line 1\r\nLine 2\nLine 3\r\n')
    await writeFile(path.join(vault, 'bad:title.md'), '# Bad\n')
    await writeFile(path.join(vault, 'Thumbs.db'), 'noise')
    await writeFile(path.join(vault, '~$Lock.md'), 'office temp')
    await symlink(outside, path.join(vault, 'ext-link'))

    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: ['.obsidian', '.git', '.trash'] })
    const report = await access.health({ audit: true })

    expect(report.sambaAudit).toBeDefined()
    expect(report.sambaAudit!.healthy).toBe(false)
    expect(report.sambaAudit!.invalidFilenames.map((x) => x.path)).toEqual(['bad:title.md'])
    expect(report.sambaAudit!.externalSymlinks.map((x) => x.path)).toEqual(['ext-link'])
    expect(report.sambaAudit!.mixedLineEndings).toEqual(['mixed.md'])
    expect(report.sambaAudit!.sambaNoiseFiles).toEqual(['Thumbs.db', '~$Lock.md'])
  })
})

describe('Binary protection, render truncation, dryRun previews, and attachment move', () => {
  it('protects context from binary files and truncates huge reads & search lines in render output', async () => {
    const vault = await makeTempDir('binary-trunc-')
    await writeFile(path.join(vault, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))
    await writeFile(path.join(vault, 'huge.md'), '# Huge\n' + 'A'.repeat(30_000) + '\n')
    await writeFile(path.join(vault, 'longline.md'), 'needle ' + 'X'.repeat(500) + '\n')

    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })
    const host = makeHost()
    registerTools(host.ctx, access)

    const binRead = await access.read('pic.png')
    expect(binRead.binary).toBe(true)
    expect(binRead.mimeType).toBe('image/png')
    expect(binRead.content).toContain('Binary file: pic.png')

    const readTool = host.tools.get('obsidian_read')
    const hugeVal = await readTool.execute({ path: 'huge.md' }, { signal: new AbortController().signal })
    const renderedHuge = readTool.output.render({ path: 'huge.md' }, hugeVal)[0].text
    expect(renderedHuge).toContain('truncated')
    expect(renderedHuge).toContain('mode:"outline"')

    const searchTool = host.tools.get('obsidian_search')
    const searchVal = await searchTool.execute({ query: 'needle' }, { signal: new AbortController().signal })
    const renderedSearch = searchTool.output.render({ query: 'needle' }, searchVal)[0].text
    expect(renderedSearch.length).toBeLessThan(360)
    expect(renderedSearch).toContain('…')
  })

  it('supports dryRun for patch and move, and updates attachment references on move', async () => {
    const vault = await makeTempDir('dryrun-attach-')
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })
    await mkdir(path.join(vault, 'assets'), { recursive: true })
    await writeFile(path.join(vault, 'assets', 'arch.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]))
    await access.write('notes/doc.md', 'Embed ![[arch.png]] and MD ![img](../assets/arch.png)\n')
    await access.write('board.canvas', JSON.stringify({
      nodes: [{ id: 'n1', type: 'file', file: 'assets/arch.png', x: 0, y: 0, width: 100, height: 100 }],
      edges: [],
    }))

    // Patch dryRun previews without modifying file
    const dryPatch = await access.patch('notes/doc.md', [{ find: 'Embed', replace: 'Diagram' }], undefined, { dryRun: true })
    expect(dryPatch.dryRun).toBe(true)
    expect(dryPatch.applied).toBe(1)
    expect(dryPatch.preview).toContain('+ Diagram')
    expect((await access.read('notes/doc.md')).content).toContain('Embed')

    // Move dryRun reports affected markdown + canvas files without moving
    const dryMove = await access.move('assets/arch.png', 'media/system.png', undefined, { dryRun: true })
    expect(dryMove).toEqual({
      from: 'assets/arch.png',
      to: 'media/system.png',
      linksUpdated: true,
      dryRun: true,
      affectedFiles: ['notes/doc.md', 'board.canvas'],
    })

    // Actual attachment move updates both markdown links/embeds and canvas node
    const moved = await access.move('assets/arch.png', 'media/system.png')
    expect(moved).toEqual({ from: 'assets/arch.png', to: 'media/system.png', linksUpdated: true })
    const updatedDoc = (await access.read('notes/doc.md')).content
    expect(updatedDoc).toContain('![[system.png]]')
    expect(updatedDoc).toContain('![img](../media/system.png)')
    const updatedCanvas = JSON.parse((await access.read('board.canvas')).content)
    expect(updatedCanvas.nodes[0].file).toBe('media/system.png')
  })
})

describe('Enhanced Bases engine (dates, arrays, this.file, groupBy, displayName)', () => {
  it('evaluates today() + duration, in / array.contains, this.file.folder, groupBy, and displayName', async () => {
    const vault = await makeTempDir('bases-advanced-')
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })
    await access.write('Work/T1.md', '---\nstatus: doing\ndue: 2026-12-31\nteam: Core\n---\nBody\n')
    await access.write('Work/T2.md', '---\nstatus: todo\ndue: 2027-01-04\nteam: Infra\n---\nBody\n')
    await access.write('Work/T3.md', '---\nstatus: done\ndue: 2026-12-29\nteam: Core\n---\nBody\n')
    await access.write('Work/T4.md', '---\nstatus: todo\ndue: 2027-02-01\nteam: Core\n---\nBody\n')
    await access.write('Work/Board.base', [
      'properties:',
      '  status:',
      '    displayName: 状态',
      'filters:',
      '  and:',
      '    - file.inFolder(this.file.folder)',
      '    - status in ["todo", "doing"]',
      '    - due <= today() + "7d"',
      'views:',
      '  - type: table',
      '    name: Upcoming',
      '    groupBy:',
      '      property: team',
      '      direction: ASC',
      '    order: [file.name, status, due]',
      '    sort:',
      '      - property: due',
      '        direction: ASC',
    ].join('\n'))

    await access.index.ensureFresh()
    const baseFile = access.index.getFile('Work/Board.base')
    const baseContent = (await access.read('Work/Board.base')).content
    const fixedNow = new Date(2026, 11, 30, 12, 0, 0) // 2026-12-30

    const rows = queryBaseDocument(baseContent, access.index, { view: 'Upcoming', baseFile, now: fixedNow })
    expect(rows).toEqual([
      { 'file.path': 'Work/T1.md', team: 'Core', 'file.name': 'T1', status: 'doing', due: '2026-12-31' },
      { 'file.path': 'Work/T2.md', team: 'Infra', 'file.name': 'T2', status: 'todo', due: '2027-01-04' },
    ])

    const md = queryBaseDocument(baseContent, access.index, { view: 'Upcoming', format: 'md', baseFile, now: fixedNow })
    expect(md).toContain('| team | file.name | 状态 | due |')
  })
})

describe('Cross-vault search & task queries (vault: "*")', () => {
  it('aggregates search hits and tasks across all configured vaults', async () => {
    const v1 = await makeTempDir('xv-personal-')
    const v2 = await makeTempDir('xv-work-')
    await writeFile(path.join(v1, 'home.md'), '# Home\nSamba config\n- [ ] Buy NAS\n')
    await writeFile(path.join(v2, 'ops.md'), '# Ops\nSamba permissions\n- [ ] Check ACL\n')

    const setup = await setupAccess(
      {
        vaultPath: v1,
        clientVaultName: 'Personal',
        vaults: [{ name: 'work', path: v2, clientVaultName: 'Work' }],
        useCli: false,
        excludeDirs: ['.obsidian', '.git', '.trash'],
        windowsCompatible: true,
      },
      { detectVaultRoot: async () => null, cliAvailable: async () => false },
    )
    disposables.push(() => setup.registry?.dispose())

    const host = makeHost()
    registerTools(host.ctx, setup.access, [], { registry: setup.registry, clientVaultName: setup.clientVaultName })

    const hits = await host.call('obsidian_search', { query: 'Samba', vault: '*' })
    expect(hits.map((h: any) => `${h.vault}:${h.path}`)).toEqual(['Personal:home.md', 'work:ops.md'])

    const tasks = await host.call('obsidian_tasks_query', { todo: true, vault: '*' })
    expect(tasks.map((t: any) => `${t.vault}:${t.text}`)).toEqual(['Personal:Buy NAS', 'work:Check ACL'])
  })
})
