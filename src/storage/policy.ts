export type LineEndingMode = 'preserve' | 'lf' | 'crlf'
export type WriteMode = 'atomic' | 'in-place'

export interface VaultPolicy {
  /** Reject Windows-illegal filename characters, trailing spaces/dots, and reserved names even on Linux. */
  portableFilenames: boolean
  /** Enforce case-insensitive note identity, extension matching, and filename collision checks. */
  caseInsensitive: boolean
  /** How line endings are handled when modifying existing files. */
  lineEnding: LineEndingMode
  /** Preserve existing POSIX permission bits when replacing files via atomic rename. */
  preservePermissions: boolean
  /** Atomic temp+rename (default) or in-place write for strict SMB locking setups. */
  writeMode: WriteMode
  /** Directories skipped during walking, indexing, and search. */
  excludeDirs: readonly string[]
  /** Ignore Windows/Samba artifacts such as Thumbs.db, desktop.ini, ~$*, .smbdelete*. */
  ignoreSambaNoise: boolean
}

export interface VaultPolicyInput {
  windowsCompatible?: boolean
  portableFilenames?: boolean
  caseInsensitive?: boolean
  lineEnding?: LineEndingMode
  preservePermissions?: boolean
  writeMode?: WriteMode
  excludeDirs?: readonly string[]
  ignoreSambaNoise?: boolean
}

export const DEFAULT_EXCLUDE_DIRS: readonly string[] = ['.obsidian', '.git', '.trash']

export function createVaultPolicy(input: VaultPolicyInput = {}): VaultPolicy {
  const winCompat = input.windowsCompatible ?? false
  return {
    portableFilenames: input.portableFilenames ?? winCompat,
    caseInsensitive: input.caseInsensitive ?? (winCompat || process.platform === 'win32'),
    lineEnding: input.lineEnding ?? 'preserve',
    preservePermissions: input.preservePermissions ?? true,
    writeMode: input.writeMode ?? 'atomic',
    excludeDirs: input.excludeDirs ?? DEFAULT_EXCLUDE_DIRS,
    ignoreSambaNoise: input.ignoreSambaNoise ?? true,
  }
}

const SAMBA_NOISE_NAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store'])

export function isIgnoredVaultEntry(name: string, policy: Pick<VaultPolicy, 'excludeDirs' | 'ignoreSambaNoise'>): boolean {
  if (name.startsWith('.') || policy.excludeDirs.includes(name)) return true
  if (!policy.ignoreSambaNoise) return false
  const lower = name.toLowerCase()
  if (SAMBA_NOISE_NAMES.has(lower)) return true
  if (name.startsWith('~$')) return true
  return false
}
