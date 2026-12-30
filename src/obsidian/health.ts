import path from 'node:path'
import { access, lstat, readdir, realpath } from 'node:fs/promises'
import { binaryAvailable } from '../spawn.js'
import { foldCase } from '../case-fold.js'
import { normalizeVaultPath } from '../vault-path.js'
import { validatePortablePath } from '../storage/path-guard.js'
import { isIgnoredVaultEntry, type VaultPolicy } from '../storage/policy.js'
import type { VaultIndex, VaultIndexStats } from '../index/vault-index.js'
import { queryGitHistory } from './git-history.js'

export interface SambaAuditReport {
  invalidFilenames: Array<{ path: string; reason: string }>
  caseCollisions: string[][]
  externalSymlinks: Array<{ path: string; target: string }>
  mixedLineEndings: string[]
  sambaNoiseFiles: string[]
  healthy: boolean
}

export interface VaultHealthReport {
  vaultRoot: string
  policy: VaultPolicy
  index: VaultIndexStats
  externalTools: {
    rg: boolean
    git: boolean
    defuddle: boolean
    knap: boolean
    ob: boolean
  }
  git: {
    isGitRepo: boolean
    branch?: string
    dirty?: boolean
    changedFiles?: number
  }
  sambaAudit?: SambaAuditReport
}

const NOISE_NAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store'])

function isSambaNoiseFile(name: string): boolean {
  const lower = name.toLowerCase()
  return NOISE_NAMES.has(lower) || name.startsWith('~$') || name.startsWith('.smbdelete')
}

export async function runSambaAudit(
  vaultRoot: string,
  policy: VaultPolicy,
  index: VaultIndex,
  signal?: AbortSignal,
): Promise<SambaAuditReport> {
  const resolvedRoot = await realpath(vaultRoot)
  const invalidFilenames: Array<{ path: string; reason: string }> = []
  const caseGroups = new Map<string, string[]>()
  const externalSymlinks: Array<{ path: string; target: string }> = []
  const sambaNoiseFiles: string[] = []

  const visit = async (dir: string): Promise<void> => {
    signal?.throwIfAborted()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      signal?.throwIfAborted()
      const full = path.join(dir, entry.name)
      const rel = normalizeVaultPath(path.relative(vaultRoot, full))

      if (isSambaNoiseFile(entry.name)) {
        sambaNoiseFiles.push(rel)
        continue
      }
      if (entry.name.startsWith('.') || policy.excludeDirs.includes(entry.name)) continue

      // Check Windows filename portability on this entry
      try {
        validatePortablePath(entry.name)
      } catch (err) {
        invalidFilenames.push({ path: rel, reason: (err as Error).message })
      }

      // Track case-insensitive collision groups
      const folded = foldCase(rel)
      const list = caseGroups.get(folded) ?? []
      list.push(rel)
      caseGroups.set(folded, list)

      // Check symlinks pointing outside vault root
      const linfo = await lstat(full).catch(() => null)
      if (linfo?.isSymbolicLink()) {
        const target = await realpath(full).catch(() => null)
        if (target) {
          const fromRoot = path.relative(resolvedRoot, target)
          if (fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
            externalSymlinks.push({ path: rel, target })
          }
        }
        continue
      }

      if (entry.isDirectory()) {
        await visit(full)
      }
    }
  }

  await visit(vaultRoot)

  const caseCollisions = [...caseGroups.values()]
    .filter((group) => group.length > 1)
    .map((group) => group.sort())
    .sort((a, b) => a[0].localeCompare(b[0]))

  const mixedLineEndings = index
    .getMarkdownFiles()
    .filter((file) => file.snapshot?.hasMixedLineEndings)
    .map((file) => file.path)
    .sort()

  invalidFilenames.sort((a, b) => a.path.localeCompare(b.path))
  externalSymlinks.sort((a, b) => a.path.localeCompare(b.path))
  sambaNoiseFiles.sort()

  const healthy =
    invalidFilenames.length === 0 &&
    caseCollisions.length === 0 &&
    externalSymlinks.length === 0 &&
    mixedLineEndings.length === 0 &&
    sambaNoiseFiles.length === 0

  return {
    invalidFilenames,
    caseCollisions,
    externalSymlinks,
    mixedLineEndings,
    sambaNoiseFiles,
    healthy,
  }
}

export async function inspectVaultHealth(
  vaultRoot: string,
  policy: VaultPolicy,
  index: VaultIndex,
  options: { audit?: boolean } = {},
  signal?: AbortSignal,
): Promise<VaultHealthReport> {
  await index.ensureFresh(signal)

  const [rg, git, defuddle, knap, ob, hasGitDir] = await Promise.all([
    binaryAvailable('rg', signal),
    binaryAvailable('git', signal),
    binaryAvailable('defuddle', signal),
    binaryAvailable('knap', signal),
    binaryAvailable('ob', signal),
    access(path.join(vaultRoot, '.git')).then(() => true, () => false),
  ])

  let gitSummary: VaultHealthReport['git'] = { isGitRepo: hasGitDir }
  if (hasGitDir && git) {
    try {
      const st = await queryGitHistory(vaultRoot, 'status', {}, signal)
      if (st.action === 'status') {
        gitSummary = {
          isGitRepo: true,
          branch: st.branch,
          dirty: st.dirty,
          changedFiles: st.files.length,
        }
      }
    } catch {
      // keep isGitRepo: true without branch details if git status failed
    }
  }

  const sambaAudit = options.audit !== false
    ? await runSambaAudit(vaultRoot, policy, index, signal)
    : undefined

  return {
    vaultRoot,
    policy,
    index: index.getStats(),
    externalTools: { rg, git, defuddle, knap, ob },
    git: gitSummary,
    ...(sambaAudit ? { sambaAudit } : {}),
  }
}
