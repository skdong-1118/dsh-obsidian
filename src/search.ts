import path from 'node:path'
import { readFile, readdir } from 'node:fs/promises'
import { run, binaryAvailable } from './spawn.js'
import { guardPath, normalizeVaultPath } from './vault-path.js'
import { includesFolded } from './case-fold.js'
import { isIgnoredVaultEntry } from './storage/policy.js'
import { hasFileExtension } from './storage/path-guard.js'
import type { SearchHit } from './access.js'

export interface SearchOptions {
  dir?: string
  context?: number
  limit?: number
  caseInsensitive?: boolean
  ignoreSambaNoise?: boolean
}
interface RawMatch { file: string; line: number }

interface RgMatchEvent {
  type?: string
  data?: {
    path?: { text?: string }
    line_number?: number
  }
}

export async function searchVault(
  vaultRoot: string,
  excludeDirs: readonly string[],
  query: string,
  opts: SearchOptions = {},
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  const context = opts.context ?? 1
  const limit = opts.limit ?? 50
  const caseInsensitive = opts.caseInsensitive ?? (process.platform === 'win32')
  const ignoreSambaNoise = opts.ignoreSambaNoise ?? false
  const base = opts.dir ? guardPath(vaultRoot, opts.dir) : vaultRoot
  const matches = await rawMatches(base, excludeDirs, query, caseInsensitive, ignoreSambaNoise, signal)
  signal?.throwIfAborted()
  matches.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))
  const hits: SearchHit[] = []
  const cache = new Map<string, string[]>()
  for (const { file, line } of matches) {
    if (hits.length >= limit) break
    let lines = cache.get(file)
    if (!lines) {
      lines = (await readFile(file, { encoding: 'utf8', signal })).split(/\r?\n/)
      cache.set(file, lines)
    }
    const idx = line - 1
    if (!includesFolded(lines[idx] ?? '', query)) continue
    hits.push({
      path: normalizeVaultPath(path.relative(vaultRoot, file)),
      line,
      lineText: lines[idx] ?? '',
      contextBefore: lines.slice(Math.max(0, idx - context), idx),
      contextAfter: lines.slice(idx + 1, idx + 1 + context),
    })
  }
  return hits
}

export async function walkVaultFiles(
  dir: string,
  excludeDirs: readonly string[],
  ext: string,
  signal?: AbortSignal,
  opts: { caseInsensitive?: boolean; ignoreSambaNoise?: boolean } = {},
): Promise<string[]> {
  const caseInsensitive = opts.caseInsensitive ?? (process.platform === 'win32')
  const ignoreSambaNoise = opts.ignoreSambaNoise ?? false
  const files: string[] = []
  await visit(dir)
  return files

  async function visit(directory: string): Promise<void> {
    signal?.throwIfAborted()
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      signal?.throwIfAborted()
      return
    }
    signal?.throwIfAborted()
    for (const entry of entries) {
      if (isIgnoredVaultEntry(entry.name, { excludeDirs, ignoreSambaNoise })) continue
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) await visit(full)
      else if (hasFileExtension(entry.name, ext, caseInsensitive)) files.push(full)
    }
  }
}

async function rawMatches(
  base: string,
  excludeDirs: readonly string[],
  query: string,
  caseInsensitive: boolean,
  ignoreSambaNoise: boolean,
  signal?: AbortSignal,
): Promise<RawMatch[]> {
  try {
    if (await binaryAvailable('rg', signal)) {
      return await rgMatches(base, excludeDirs, query, caseInsensitive, signal)
    }
  } catch {
    signal?.throwIfAborted()
    // Fall through to the JS scan if the optional command failed.
  }
  return jsMatches(base, excludeDirs, query, caseInsensitive, ignoreSambaNoise, signal)
}

export function rgArgs(query: string, excludeDirs: readonly string[]): string[] {
  const args = ['--json', '-n', '-i', '-F', '--no-heading', '--with-filename', '--no-ignore', '-e', query]
  for (const d of excludeDirs) args.push('-g', `!**/${d}/**`)
  return args
}

async function rgMatches(
  base: string,
  excludeDirs: readonly string[],
  query: string,
  caseInsensitive: boolean,
  signal?: AbortSignal,
): Promise<RawMatch[]> {
  const args = rgArgs(query, excludeDirs)
  args.push(base)
  const { stdout } = await run('rg', args, { signal })
  signal?.throwIfAborted()
  const out: RawMatch[] = []
  for (const line of stdout.split('\n')) {
    if (!line) continue
    let event: RgMatchEvent
    try {
      event = JSON.parse(line) as RgMatchEvent
    } catch {
      continue
    }
    if (event.type !== 'match') continue
    const file = event.data?.path?.text
    const lineNo = event.data?.line_number
    if (file && typeof lineNo === 'number' && Number.isInteger(lineNo)) out.push({ file, line: lineNo })
  }
  return out.filter((m) => hasFileExtension(m.file, 'md', caseInsensitive))
}

async function jsMatches(
  base: string,
  excludeDirs: readonly string[],
  query: string,
  caseInsensitive: boolean,
  ignoreSambaNoise: boolean,
  signal?: AbortSignal,
): Promise<RawMatch[]> {
  const needle = query
  const out: RawMatch[] = []
  for (const file of await walkVaultFiles(base, excludeDirs, 'md', signal, { caseInsensitive, ignoreSambaNoise })) {
    const lines = (await readFile(file, { encoding: 'utf8', signal })).split(/\r?\n/)
    lines.forEach((text, i) => {
      if (includesFolded(text, needle)) out.push({ file, line: i + 1 })
    })
  }
  return out
}
