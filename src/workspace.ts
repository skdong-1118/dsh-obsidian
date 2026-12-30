import path from 'node:path'

export function isWorkspaceInVault(vaultRoot: string, cwd: string | undefined): boolean {
  if (!cwd || !path.isAbsolute(cwd)) return false
  const relative = path.relative(path.resolve(vaultRoot), path.resolve(cwd))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export function isWorkspaceAllowed(
  vaultRoots: readonly string[],
  allowedWorkspaces: readonly string[],
  cwd: string | undefined,
): boolean {
  if (!cwd || !path.isAbsolute(cwd)) return false
  for (const root of vaultRoots) {
    if (root && isWorkspaceInVault(root, cwd)) return true
  }
  for (const allowed of allowedWorkspaces) {
    if (allowed && isWorkspaceInVault(allowed, cwd)) return true
  }
  return false
}
