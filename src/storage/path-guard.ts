import path from 'node:path'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { foldCase } from '../case-fold.js'
import { guardPath, normalizeVaultPath } from '../vault-path.js'

const WINDOWS_FORBIDDEN_CHARS = /[<>:"|?*\x00-\x1f]/
const WINDOWS_RESERVED_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

export class PathPolicyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PathPolicyError'
  }
}

export class CaseCollisionError extends Error {
  constructor(public readonly requestedPath: string, public readonly existingPath: string) {
    super(`Case collision: "${requestedPath}" conflicts with existing "${existingPath}"`)
    this.name = 'CaseCollisionError'
  }
}

/**
 * Validates that a vault-relative path is safe for Windows / Samba clients:
 * no forbidden characters, no trailing dots or spaces on segments, no reserved device names.
 */
export function validatePortablePath(rel: string): void {
  const normalized = normalizeVaultPath(rel)
  const segments = normalized.split('/').filter(Boolean)
  for (const seg of segments) {
    if (seg === '.' || seg === '..') continue
    if (WINDOWS_FORBIDDEN_CHARS.test(seg)) {
      throw new PathPolicyError(`Filename segment "${seg}" contains characters forbidden on Windows/Samba (<>:"|?* or control chars)`)
    }
    if (/[ .]$/.test(seg)) {
      throw new PathPolicyError(`Filename segment "${seg}" ends with a space or dot, which breaks on Windows/Samba`)
    }
    if (WINDOWS_RESERVED_NAMES.test(seg)) {
      throw new PathPolicyError(`Filename segment "${seg}" uses a Windows reserved device name`)
    }
  }
}

/**
 * Resolves the closest existing ancestor of `abs` via `realpath` and ensures it
 * remains inside `realpath(vaultRoot)`. Prevents symlink escapes for both reads and writes.
 */
export async function assertRealpathInsideVault(vaultRoot: string, abs: string): Promise<void> {
  const resolvedRoot = await realpath(vaultRoot)
  let ancestor = abs
  const normalizedRoot = path.resolve(vaultRoot)
  while (ancestor !== normalizedRoot) {
    try {
      await lstat(ancestor)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  const resolvedAncestor = await realpath(ancestor)
  const relative = path.relative(resolvedRoot, resolvedAncestor)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Path resolves outside the vault via symlink: ${abs}`)
  }
}

/**
 * Ensures creating or writing `rel` on a case-sensitive filesystem (like Linux)
 * does not introduce a case-only duplicate alongside an existing file or directory
 * that would collide on Windows over Samba.
 */
export async function assertNoCaseCollision(
  vaultRoot: string,
  rel: string,
  options: { allowSamePath?: string } = {},
): Promise<void> {
  const normalized = normalizeVaultPath(rel)
  const abs = guardPath(vaultRoot, normalized)
  const canonical = normalizeVaultPath(path.relative(path.resolve(vaultRoot), abs))
  if (!canonical) return

  const segments = canonical.split('/')
  const allowCanonical = options.allowSamePath
    ? normalizeVaultPath(path.relative(path.resolve(vaultRoot), guardPath(vaultRoot, options.allowSamePath)))
    : undefined
  const allowSegments = allowCanonical ? allowCanonical.split('/') : undefined

  let currentDir = path.resolve(vaultRoot)
  const matchedPrefix: string[] = []

  for (let i = 0; i < segments.length; i++) {
    const wanted = segments[i]
    const wantedFolded = foldCase(wanted)
    let entries: string[]
    try {
      entries = await readdir(currentDir)
    } catch {
      // Directory doesn't exist yet, so no further collision is possible.
      return
    }
    const exactMatch = entries.find((entry) => entry === wanted)
    if (exactMatch) {
      matchedPrefix.push(exactMatch)
      currentDir = path.join(currentDir, exactMatch)
      continue
    }
    const foldedMatch = entries.find((entry) => foldCase(entry) === wantedFolded)
    if (foldedMatch) {
      // Allow case-only rename of the exact same source path (e.g. moving note.md -> Note.md).
      const isAllowedSelf =
        allowSegments !== undefined &&
        i === segments.length - 1 &&
        allowSegments.length === segments.length &&
        allowSegments.slice(0, i).every((seg, idx) => foldCase(seg) === foldCase(matchedPrefix[idx] ?? '')) &&
        allowSegments[i] === foldedMatch
      if (!isAllowedSelf) {
        const existingRel = [...matchedPrefix, foldedMatch].join('/')
        throw new CaseCollisionError(canonical, existingRel)
      }
      return
    }
    // Segment does not exist yet; deeper segments cannot collide.
    return
  }
}

export function pathKey(value: string, caseInsensitive: boolean): string {
  const normalized = normalizeVaultPath(value)
  return caseInsensitive ? foldCase(normalized) : normalized
}

export function hasFileExtension(filePath: string, ext: string, caseInsensitive: boolean): boolean {
  const normalized = normalizeVaultPath(filePath)
  const suffix = `.${ext}`
  return caseInsensitive
    ? normalized.toLowerCase().endsWith(suffix.toLowerCase())
    : normalized.endsWith(suffix)
}
