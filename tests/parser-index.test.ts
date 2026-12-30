import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseMarkdownNote } from '../src/parser/markdown.js'
import { FsAccess } from '../src/fs-access.js'

let tmp: string | undefined
const accesses: FsAccess[] = []

afterEach(async () => {
  while (accesses.length) accesses.pop()?.dispose()
  if (tmp) await rm(tmp, { recursive: true, force: true })
  tmp = undefined
})

describe('parseMarkdownNote (single-pass AST)', () => {
  it('extracts headings, links, embeds, tags, aliases, tasks, and word count while skipping code/comments', () => {
    const content = [
      '---',
      '# yaml comment #not-a-tag',
      'title: Spec',
      'tags: [architecture, "#nested/tag"]',
      'aliases: [Design Doc, 架构文档]',
      '---',
      '# Overview',
      '',
      'See [[Alpha#sec|Alpha Note]], ![[Diagram]], and [Beta](docs/beta.md#top).',
      'Real tag #project/v2 and `#inline-fake` and %% #comment-fake [[Ghost]] %%.',
      '',
      '```ts',
      'const x = "#code-fake [[CodeGhost]]"',
      '// - [ ] fake task in code',
      '```',
      '',
      '## Tasks',
      '- [ ] Write parser',
      '- [x] Ship index',
      '1. [/] In progress item',
      '',
    ].join('\n')

    const snap = parseMarkdownNote(content)
    expect(snap.headings.map((h) => ({ level: h.level, text: h.text }))).toEqual([
      { level: 1, text: 'Overview' },
      { level: 2, text: 'Tasks' },
    ])
    expect(snap.wikilinks.map((l) => ({ target: l.target, embed: l.embed, subpath: l.subpath, alias: l.alias }))).toEqual([
      { target: 'Alpha', embed: false, subpath: '#sec', alias: 'Alpha Note' },
      { target: 'Diagram', embed: true, subpath: undefined, alias: undefined },
    ])
    expect(snap.markdownLinks.map((l) => ({ target: l.target, subpath: l.subpath }))).toEqual([
      { target: 'docs/beta.md', subpath: '#top' },
    ])
    expect(snap.tags.sort()).toEqual(['architecture', 'nested/tag', 'project/v2'])
    expect(snap.aliases).toEqual(['Design Doc', '架构文档'])
    expect(snap.tasks.map((t) => ({ status: t.status, completed: t.completed, text: t.text, heading: t.heading }))).toEqual([
      { status: ' ', completed: false, text: 'Write parser', heading: 'Tasks' },
      { status: 'x', completed: true, text: 'Ship index', heading: 'Tasks' },
      { status: '/', completed: true, text: 'In progress item', heading: 'Tasks' },
    ])
    expect(snap.wordCount.words).toBeGreaterThan(15)
  })
})

describe('VaultIndex graph, metadata, and full reference move', () => {
  it('computes outgoing links, backlinks, unresolved links, orphans, deadends, properties, and aliases', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'index-vault-'))
    const access = new FsAccess(tmp, { windowsCompatible: true, excludeDirs: ['.obsidian', '.git', '.trash'] })
    accesses.push(access)

    await access.write('hub.md', '---\nstatus: active\npriority: 1\naliases: [Home]\n---\nLinks [[leaf]] and [[Missing Note]].\n')
    await access.write('leaf.md', '---\nstatus: done\n---\nNo outgoing links here.\n')
    await access.write('island.md', '---\nreviewed: true\n---\nAlone.\n')

    const links = await access.graph('links', 'hub.md')
    expect(links).toEqual({
      kind: 'links',
      path: 'hub.md',
      links: [
        { target: 'leaf', resolved: 'leaf.md', line: 6, kind: 'wiki', embed: false },
        { target: 'Missing Note', resolved: null, line: 6, kind: 'wiki', embed: false },
      ],
    })

    const unresolved = await access.graph('unresolved')
    expect(unresolved).toEqual({
      kind: 'unresolved',
      links: [{ target: 'Missing Note', count: 1, sources: ['hub.md'] }],
    })

    const orphans = await access.graph('orphans')
    expect(orphans).toEqual({ kind: 'orphans', paths: ['hub.md', 'island.md'] })

    const deadends = await access.graph('deadends')
    expect(deadends).toEqual({ kind: 'deadends', paths: ['island.md', 'leaf.md'] })

    const props = await access.vaultMetadata('properties')
    expect(props.kind).toBe('properties')
    if (props.kind === 'properties') {
      expect(props.properties).toEqual(expect.arrayContaining([
        { name: 'status', count: 2, types: ['text'] },
        { name: 'priority', count: 1, types: ['number'] },
        { name: 'reviewed', count: 1, types: ['checkbox'] },
      ]))
    }

    const aliases = await access.vaultMetadata('aliases')
    expect(aliases).toEqual({ kind: 'aliases', aliases: [{ alias: 'Home', path: 'hub.md' }] })
  })

  it('rewrites wikilinks, Markdown links, and Canvas file nodes on move', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'move-vault-'))
    const access = new FsAccess(tmp, { windowsCompatible: true, excludeDirs: ['.obsidian'] })
    accesses.push(access)

    await access.write('docs/spec.md', '# Spec\n')
    await access.write('notes/ref.md', 'Wiki [[spec]] and MD [Read Spec](../docs/spec.md#intro)\n')
    await access.write('board.canvas', JSON.stringify({
      nodes: [{ id: 'n1', type: 'file', file: 'docs/spec.md', x: 0, y: 0, width: 300, height: 200 }],
      edges: [],
    }))

    const moved = await access.move('docs/spec.md', 'archive/final-spec.md')
    expect(moved).toEqual({ from: 'docs/spec.md', to: 'archive/final-spec.md', linksUpdated: true })

    const refContent = (await access.read('notes/ref.md')).content
    expect(refContent).toContain('[[final-spec]]')
    expect(refContent).toContain('[Read Spec](../archive/final-spec.md#intro)')

    const canvasJson = JSON.parse((await access.read('board.canvas')).content)
    expect(canvasJson.nodes[0].file).toBe('archive/final-spec.md')
  })

  it('picks up external disk edits when watchVault is enabled', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'watch-vault-'))
    const access = new FsAccess(tmp, { windowsCompatible: true, excludeDirs: [] }, { watch: true })
    accesses.push(access)

    await access.write('a.md', '# A\n')
    expect(await access.list()).toEqual([{ path: 'a.md', title: 'a' }])

    // Simulate an external Windows Samba write
    await mkdir(path.join(tmp, 'sub'), { recursive: true })
    await writeFile(path.join(tmp, 'sub', 'b.md'), 'Links to [[a]] #fresh\n')

    await vi.waitFor(async () => {
      expect((await access.backlinks('a.md')).map((b) => b.path)).toEqual(['sub/b.md'])
    }, { timeout: 2000 })
    expect(await access.listTags()).toEqual([{ tag: '#fresh', count: 1 }])
  })
})
