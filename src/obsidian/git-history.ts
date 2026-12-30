import path from 'node:path'
import { access } from 'node:fs/promises'
import { run } from '../spawn.js'
import { guardPath, normalizeVaultPath } from '../vault-path.js'

export interface GitStatusFile {
  status: string
  path: string
}

export interface GitCommitInfo {
  hash: string
  date: string
  author: string
  subject: string
}

export type GitHistoryResult =
  | { action: 'status'; branch: string; dirty: boolean; files: GitStatusFile[] }
  | { action: 'log'; commits: GitCommitInfo[] }
  | { action: 'diff'; diff: string }
  | { action: 'show'; ref: string; path: string; content: string }

export interface GitHistoryOptions {
  path?: string
  ref?: string
  limit?: number
}

const SAFE_GIT_REF = /^[A-Za-z0-9._/@~^][A-Za-z0-9._/@~^{}-]*$/

function validateGitRef(ref: string): string {
  const trimmed = ref.trim()
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..') || !SAFE_GIT_REF.test(trimmed)) {
    throw new Error(`Invalid git ref: ${ref}`)
  }
  return trimmed
}

async function ensureGitRepo(vaultRoot: string): Promise<void> {
  try {
    await access(path.join(vaultRoot, '.git'))
  } catch {
    throw new Error('Vault is not a Git repository (no .git found at vault root)')
  }
}

function canonicalOptionalPath(vaultRoot: string, rel?: string): string | undefined {
  if (!rel) return undefined
  const abs = guardPath(vaultRoot, rel)
  const canonical = normalizeVaultPath(path.relative(path.resolve(vaultRoot), abs))
  return canonical || undefined
}

export async function queryGitHistory(
  vaultRoot: string,
  action: 'status' | 'log' | 'diff' | 'show',
  opts: GitHistoryOptions = {},
  signal?: AbortSignal,
): Promise<GitHistoryResult> {
  await ensureGitRepo(vaultRoot)
  const targetPath = canonicalOptionalPath(vaultRoot, opts.path)

  if (action === 'status') {
    const argv = ['status', '--porcelain=v1', '--branch', '-uall']
    if (targetPath) argv.push('--', targetPath)
    const { stdout } = await run('git', argv, { cwd: vaultRoot, signal })
    const lines = stdout.split(/\r?\n/).filter(Boolean)
    let branch = ''
    const files: GitStatusFile[] = []
    for (const line of lines) {
      if (line.startsWith('## ')) {
        branch = line.slice(3).trim()
        continue
      }
      if (line.length >= 4) {
        files.push({
          status: line.slice(0, 2).trim() || '??',
          path: normalizeVaultPath(line.slice(3).trim().replace(/^"|"$/g, '')),
        })
      }
    }
    return { action: 'status', branch, dirty: files.length > 0, files }
  }

  if (action === 'log') {
    const limit = Math.max(1, Math.min(100, opts.limit ?? 15))
    const argv = ['log', `-n`, String(limit), '--pretty=format:%H%x1f%aI%x1f%an%x1f%s']
    if (targetPath) argv.push('--', targetPath)
    const { stdout } = await run('git', argv, { cwd: vaultRoot, signal })
    const commits: GitCommitInfo[] = stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hash, date, author, subject] = line.split('\x1f')
        return { hash: hash ?? '', date: date ?? '', author: author ?? '', subject: subject ?? '' }
      })
    return { action: 'log', commits }
  }

  if (action === 'diff') {
    const argv = ['diff', '--no-color']
    if (opts.ref) argv.push(validateGitRef(opts.ref))
    if (targetPath) argv.push('--', targetPath)
    const { stdout } = await run('git', argv, { cwd: vaultRoot, signal })
    return { action: 'diff', diff: stdout }
  }

  if (!targetPath) throw new Error('path is required for git history action "show"')
  const ref = validateGitRef(opts.ref ?? 'HEAD')
  const { stdout } = await run('git', ['show', `${ref}:${targetPath}`], { cwd: vaultRoot, signal })
  return { action: 'show', ref, path: targetPath, content: stdout }
}
