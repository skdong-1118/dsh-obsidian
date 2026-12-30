import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FsAccess } from '../src/fs-access.js'
import { CaseCollisionError, PathPolicyError } from '../src/storage/path-guard.js'
import { ConflictError } from '../src/storage/fs-store.js'
import { resolveVaultRoot } from '../src/vault-path.js'

let tmp: string | undefined
let outside: string | undefined

afterEach(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true })
  if (outside) await rm(outside, { recursive: true, force: true })
  tmp = undefined
  outside = undefined
})

async function makeVault(): Promise<string> {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'samba-vault-'))
  return tmp
}

describe('Samba / Windows compatibility on Linux', () => {
  it('blocks Windows-forbidden filename characters, trailing spaces/dots, and reserved names', async () => {
    const vault = await makeVault()
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: ['.obsidian', '.git', '.trash'] })

    await expect(access.write('Meeting: 2026.md', 'hi')).rejects.toThrow(PathPolicyError)
    await expect(access.write('Question?.md', 'hi')).rejects.toThrow(PathPolicyError)
    await expect(access.write('Folder /Note.md', 'hi')).rejects.toThrow(PathPolicyError)
    await expect(access.write('TrailingDot./Note.md', 'hi')).rejects.toThrow(PathPolicyError)
    await expect(access.write('CON.md', 'hi')).rejects.toThrow(PathPolicyError)
    await expect(access.write('notes/NUL.md', 'hi')).rejects.toThrow(PathPolicyError)
    await expect(access.write('notes/Valid-Note_2026.md', 'ok')).resolves.toMatchObject({ created: true })
  })

  it('prevents case-only file and directory collisions while allowing case-only renames', async () => {
    const vault = await makeVault()
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })

    await access.write('Projects/Design.md', '# Design\n')
    await expect(access.write('projects/other.md', '# Other\n')).rejects.toThrow(CaseCollisionError)
    await expect(access.write('Projects/design.md', '# Dup\n')).rejects.toThrow(CaseCollisionError)

    // Case-only rename of the same file is permitted
    const moved = await access.move('Projects/Design.md', 'Projects/design.md')
    expect(moved).toMatchObject({ from: 'Projects/Design.md', to: 'Projects/design.md' })
    expect((await access.read('Projects/design.md')).content).toBe('# Design\n')
  })

  it('recognizes uppercase .MD extensions when windowsCompatible is enabled', async () => {
    const vault = await makeVault()
    await writeFile(path.join(vault, 'Upper.MD'), 'Samba uppercase extension keyword\n')
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })

    expect(await access.list()).toEqual([{ path: 'Upper.MD', title: 'Upper' }])
    const hits = await access.search('keyword')
    expect(hits.map((h) => h.path)).toEqual(['Upper.MD'])
  })

  it('blocks symlink escapes for both reads and writes', async () => {
    if (process.platform === 'win32') return
    const vault = await makeVault()
    outside = await mkdtemp(path.join(os.tmpdir(), 'outside-'))
    await writeFile(path.join(outside, 'secret.md'), 'top secret')
    await symlink(outside, path.join(vault, 'escape-dir'))

    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })
    await expect(access.read('escape-dir/secret.md')).rejects.toThrow(/symlink|outside/)
    await expect(access.write('escape-dir/pwn.md', 'bad')).rejects.toThrow(/symlink|outside/)
  })

  it('preserves POSIX permissions across atomic writes and supports in-place writeMode', async () => {
    if (process.platform === 'win32') return
    const vault = await makeVault()
    const target = path.join(vault, 'shared.md')
    await writeFile(target, 'v1\n')
    await chmod(target, 0o664)

    const atomicAccess = new FsAccess(vault, { windowsCompatible: true, writeMode: 'atomic', excludeDirs: [] })
    await atomicAccess.write('shared.md', 'v2\n')
    expect((await stat(target)).mode & 0o777).toBe(0o664)

    const inPlaceAccess = new FsAccess(vault, { windowsCompatible: true, writeMode: 'in-place', excludeDirs: [] })
    await inPlaceAccess.write('shared.md', 'v3\n')
    expect(await readFile(target, 'utf8')).toBe('v3\n')
  })

  it('detects concurrent external edits via ETag optimistic locking', async () => {
    const vault = await makeVault()
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })
    await access.write('note.md', 'Line A\nLine B\n')
    const initial = await access.read('note.md')
    expect(initial.etag).toMatch(/^v1:[0-9a-f]{16}$/)

    // Simulate Windows Obsidian editing the file over Samba
    await writeFile(path.join(vault, 'note.md'), 'Line A (edited on Windows)\nLine B\n')

    await expect(access.write('note.md', 'Stale overwrite', { expectedEtag: initial.etag })).rejects.toThrow(ConflictError)
    await expect(access.patch('note.md', [{ find: 'Line B', replace: 'Line C' }], initial.etag)).rejects.toThrow(ConflictError)
    await expect(access.editSection('note.md', { position: 'append', content: 'More' }, initial.etag)).rejects.toThrow(ConflictError)

    // Re-reading yields fresh ETag and succeeds
    const fresh = await access.read('note.md')
    const patched = await access.patch('note.md', [{ find: 'Line B', replace: 'Line C' }], fresh.etag)
    expect(patched.applied).toBe(1)
    expect((await access.read('note.md')).content).toBe('Line A (edited on Windows)\nLine C\n')
  })

  it('preserves CRLF line endings across frontmatter updates, appends, and patches', async () => {
    const vault = await makeVault()
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })
    const initial = '---\r\ntitle: Win\r\n---\r\n# Intro\r\nHello\r\n'
    await writeFile(path.join(vault, 'crlf.md'), initial)

    await access.setProperty('crlf.md', 'status', 'active')
    await access.append('crlf.md', 'Appended line')
    await access.patch('crlf.md', [{ find: 'Hello', replace: 'World' }])

    const raw = await readFile(path.join(vault, 'crlf.md'), 'utf8')
    expect(raw).not.toMatch(/(?<!\r)\n/)
    expect(raw).toContain('status: active\r\n')
    expect(raw).toContain('World\r\nAppended line')
  })

  it('ignores Windows/Samba noise files in listings', async () => {
    const vault = await makeVault()
    await writeFile(path.join(vault, 'Thumbs.db'), 'binary')
    await writeFile(path.join(vault, 'desktop.ini'), 'ini')
    await writeFile(path.join(vault, '~$Draft.md'), 'temp lock')
    await writeFile(path.join(vault, 'real.md'), '# Real\n')

    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: [] })
    expect(await access.list(undefined, 50, 'md')).toEqual([{ path: 'real.md', title: 'real' }])
    expect(await access.list(undefined, 50, 'db')).toEqual([])
    expect(await access.list(undefined, 50, 'ini')).toEqual([])
  })

  it('lists and restores files from .trash/', async () => {
    const vault = await makeVault()
    const access = new FsAccess(vault, { windowsCompatible: true, excludeDirs: ['.trash'] })
    await access.write('notes/keep.md', '# Restore me\n')
    const del = await access.delete('notes/keep.md')

    const listed = await access.trash('list')
    expect(listed.action).toBe('list')
    if (listed.action === 'list') {
      expect(listed.entries.map((e) => e.trashPath)).toEqual([del.trashedTo])
    }

    const restored = await access.trash('restore', { trashPath: del.trashedTo })
    expect(restored).toEqual({ action: 'restore', from: del.trashedTo, restoredTo: 'notes/keep.md' })
    expect((await access.read('notes/keep.md')).content).toBe('# Restore me\n')
  })

  it('supports DSH_OBSIDIAN_VAULT_PATH environment variable fallback', () => {
    expect(resolveVaultRoot(undefined, '/detected', { DSH_OBSIDIAN_VAULT_PATH: '/srv/vault' })).toBe(path.resolve('/srv/vault'))
    expect(resolveVaultRoot('/explicit', '/detected', { DSH_OBSIDIAN_VAULT_PATH: '/srv/vault' })).toBe(path.resolve('/explicit'))
  })
})
