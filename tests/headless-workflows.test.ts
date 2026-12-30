import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { FsAccess } from '../src/fs-access.js'
import { registerTools } from '../src/tools.js'

let tmp: string | undefined

afterEach(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true })
  tmp = undefined
})

function setupToolHost(access: FsAccess, clientVaultName?: string) {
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
  registerTools(ctx, access, [], { clientVaultName })
  return {
    tools,
    call: (name: string, args: object) => tools.get(name).execute(args, { signal: new AbortController().signal }),
  }
}

describe('Headless Obsidian workflows (Linux native without Desktop GUI)', () => {
  it('reads by outline, section (including nested heading path), and line range', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'wf-read-'))
    const access = new FsAccess(tmp, { windowsCompatible: true, excludeDirs: ['.obsidian'] })
    await access.write('doc.md', [
      '---',
      'title: Guide',
      '---',
      '# Alpha',
      'Intro A',
      '## Details',
      'Alpha details',
      '# Beta',
      'Intro B',
      '## Details',
      'Beta details',
      '',
    ].join('\n'))

    const outline = await access.read('doc.md', { mode: 'outline' })
    expect(outline.content).toContain('# Alpha (L4)')
    expect(outline.content).toContain('## Details (L10)')

    const betaDetails = await access.read('doc.md', { mode: 'section', heading: 'Beta > Details' })
    expect(betaDetails.content).toBe('## Details\nBeta details')

    const range = await access.read('doc.md', { mode: 'range', startLine: 4, endLine: 5 })
    expect(range.content).toBe('# Alpha\nIntro A')
  })

  it('supports surgical section editing, patching, and batch property updates', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'wf-edit-'))
    const access = new FsAccess(tmp, { windowsCompatible: true, excludeDirs: [] })
    await access.write('plan.md', '---\nstatus: draft\nowner: alice\n---\n# Goals\n- Ship v1\n\n# Notes\nOld note\n')

    await access.editSection('plan.md', { heading: 'Goals', position: 'append', content: '- Ship v2' })
    await access.editSection('plan.md', { position: 'prepend', content: '> Summary banner\n' })
    await access.editSection('plan.md', { heading: 'Risks', position: 'append', content: '- None yet', createHeading: true })

    let content = (await access.read('plan.md')).content
    expect(content).toContain('---\n> Summary banner\n# Goals\n- Ship v1\n- Ship v2')
    expect(content).toContain('## Risks\n- None yet')

    await access.patch('plan.md', [{ find: 'Old note', replace: 'Updated note' }])
    content = (await access.read('plan.md')).content
    expect(content).toContain('Updated note')

    const props = await access.updateProperties('plan.md', { status: 'ready', priority: 2 }, ['owner'])
    expect(props.data).toEqual({ status: 'ready', priority: 2 })
  })

  it('runs daily notes and templates directly from .obsidian/*.json', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'wf-daily-'))
    await mkdir(path.join(tmp, '.obsidian'), { recursive: true })
    await writeFile(path.join(tmp, '.obsidian', 'daily-notes.json'), JSON.stringify({
      folder: 'Daily',
      format: 'YYYY/YYYY-MM-DD',
      template: 'Daily Template',
    }))
    await writeFile(path.join(tmp, '.obsidian', 'templates.json'), JSON.stringify({
      folder: 'Templates',
      dateFormat: 'YYYY-MM-DD',
      timeFormat: 'HH:mm',
    }))

    const access = new FsAccess(tmp, { windowsCompatible: true, excludeDirs: ['.obsidian'] })
    await access.write('Templates/Daily Template.md', '# {{title}} ({{date}})\n\n## Log\n\n## Tasks\n')

    const pathOnly = await access.daily('path', { date: '2026-12-30' })
    expect(pathOnly).toEqual({ path: 'Daily/2026/2026-12-30.md', exists: false })

    const appended = await access.daily('append', {
      date: '2026-12-30',
      heading: 'Tasks',
      content: '- [ ] Review Samba setup',
    })
    expect(appended.created).toBe(true)

    const dailyContent = (await access.daily('read', { date: '2026-12-30' })).content
    expect(dailyContent).toContain('# 2026-12-30 (2026-12-30)')
    expect(dailyContent).toContain('- [ ] Review Samba setup')

    const tplList = await access.templates('list')
    expect(tplList).toEqual({
      action: 'list',
      templates: [{ name: 'Daily Template', path: 'Templates/Daily Template.md' }],
    })

    const created = await access.templates('create', {
      name: 'Daily Template',
      date: '2026-12-31',
      outputPath: 'Notes/Custom.md',
    })
    expect(created).toMatchObject({ action: 'create', path: 'Notes/Custom.md', created: true })
    expect((await access.read('Notes/Custom.md')).content).toContain('# Custom (2026-12-31)')
  })

  it('queries and safely updates tasks across vault and daily notes', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'wf-tasks-'))
    const access = new FsAccess(tmp, { windowsCompatible: true, excludeDirs: [] })
    await access.write('work.md', '# Sprint\n- [ ] Build index\n- [x] Fix CRLF\n- [/] Write tests\n')

    const todo = await access.queryTasks({ todo: true })
    expect(todo).toHaveLength(1)
    expect(todo[0]).toMatchObject({ path: 'work.md', line: 2, text: 'Build index' })

    // Wrong expectedText fails safely
    await expect(access.updateTask({ path: 'work.md' }, { line: 2, done: true, expectedText: 'Something else' })).rejects.toThrow(/mismatch/)

    const updated = await access.updateTask({ path: 'work.md' }, { line: 2, done: true, expectedText: 'Build index' })
    expect(updated).toMatchObject({ previousStatus: ' ', nextStatus: 'x', text: 'Build index' })
    expect(await access.queryTasks({ todo: true })).toHaveLength(0)
  })

  it('queries .base views natively in JS without Obsidian Desktop', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'wf-base-'))
    const access = new FsAccess(tmp, { windowsCompatible: true, excludeDirs: ['.obsidian'] })
    await access.write('Projects/Alpha.md', '---\nstatus: active\npriority: 2\ndone: 3\ntotal: 4\ntags: [backend]\n---\nBody\n')
    await access.write('Projects/Beta.md', '---\nstatus: active\npriority: 1\ndone: 1\ntotal: 2\ntags: [frontend]\n---\nBody\n')
    await access.write('Projects/Gamma.md', '---\nstatus: archived\npriority: 3\n---\nBody\n')
    await access.write('Notes/Other.md', '---\nstatus: active\n---\nOutside folder\n')

    await access.write('Board.base', [
      'filters:',
      '  and:',
      '    - file.inFolder("Projects")',
      '    - status != "archived"',
      'formulas:',
      '  pct: round(done / total * 100)',
      '  label: if(priority == 1, "P1", "Normal")',
      'views:',
      '  - type: table',
      '    name: Active',
      '    order: [file.name, status, priority, formula.pct, formula.label]',
      '    sort:',
      '      - property: priority',
      '        direction: ASC',
    ].join('\n'))

    const rows = await access.queryBase({ path: 'Board.base' }, 'Active')
    expect(rows).toEqual([
      { 'file.path': 'Projects/Beta.md', 'file.name': 'Beta', status: 'active', priority: 1, 'formula.pct': 50, 'formula.label': 'P1' },
      { 'file.path': 'Projects/Alpha.md', 'file.name': 'Alpha', status: 'active', priority: 2, 'formula.pct': 75, 'formula.label': 'Normal' },
    ])

    const md = await access.queryBase({ file: 'Board.base', format: 'md' }, 'Active')
    expect(md).toContain('| file.name | status | priority | formula.pct | formula.label |')
    expect(md).toContain('| Beta | active | 1 | 50 | P1 |')
  })

  it('applies atomic batch Canvas mutations and emits obsidian:// deep links when clientVaultName is set', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'wf-canvas-'))
    const access = new FsAccess(tmp, { windowsCompatible: true, excludeDirs: [] })
    await access.write('flow.canvas', JSON.stringify({ nodes: [], edges: [] }))

    const host = setupToolHost(access, 'My Work Vault')
    const mutated = await host.call('obsidian_canvas_mutate', {
      path: 'flow.canvas',
      operations: [
        { op: 'add_node', item: { id: 'a', type: 'text', x: 0, y: 0, width: 200, height: 80, text: 'Start' } },
        { op: 'add_node', item: { id: 'b', type: 'text', x: 300, y: 0, width: 200, height: 80, text: 'End' } },
        { op: 'add_edge', item: { id: 'e1', fromNode: 'a', toNode: 'b', label: 'next' } },
        { op: 'edit', id: 'a', changes: { text: 'Kickoff' } },
      ],
    })
    expect(mutated.ids).toEqual(['a', 'b', 'e1', 'a'])

    // Removing node 'b' also cleans up edge 'e1' so the canvas remains valid
    await host.call('obsidian_canvas_mutate', {
      path: 'flow.canvas',
      operations: [{ op: 'remove', id: 'b' }],
    })
    const finalCanvas = JSON.parse((await access.read('flow.canvas')).content)
    expect(finalCanvas.nodes).toHaveLength(1)
    expect(finalCanvas.edges).toHaveLength(0)

    // Verify obsidian:// deep link rendering for Windows client UX
    await host.call('obsidian_write', { path: 'notes/hello.md', content: '# Hello\n' })
    const readTool = host.tools.get('obsidian_read')
    const readResult = await readTool.execute({ path: 'notes/hello.md' }, { signal: new AbortController().signal })
    const rendered = readTool.output.render({ path: 'notes/hello.md' }, readResult)
    expect(rendered[0].text).toContain('obsidian://open?vault=My%20Work%20Vault&file=notes%2Fhello.md')
  })
})
