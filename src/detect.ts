import path from 'node:path'
import { detectVaultRootFromAppConfig, resolveVaultRoot } from './vault-path.js'
import { binaryAvailable, clearBinaryAvailabilityCache, run } from './spawn.js'
import { FsAccess } from './fs-access.js'
import { CliAccess } from './cli-access.js'
import { VaultRegistry, type VaultEntry } from './plugin/vault-registry.js'
import type { VaultAccess } from './access.js'
import type { VaultPolicyInput, WriteMode } from './storage/policy.js'

async function obsidianCliAvailable(): Promise<boolean> {
  try {
    const { stdout } = await run('obsidian', ['version'])
    return /^\d+\.\d+\.\d+\b/m.test(stdout.trim())
  } catch {
    return false
  }
}

export interface AdditionalVaultConfig {
  name: string
  path: string
  clientVaultName?: string
  excludeDirs?: string[]
}

export interface AccessConfig {
  vaultPath?: string
  useCli: boolean
  excludeDirs: string[]
  windowsCompatible?: boolean
  writeMode?: WriteMode
  watchVault?: boolean
  clientVaultName?: string
  vaults?: readonly AdditionalVaultConfig[]
}

export interface AccessSetup {
  vaultRoot: string
  access: VaultAccess
  registry?: VaultRegistry
  companions?: readonly string[]
  clientVaultName?: string
}

export interface SetupDeps {
  detectVaultRoot: () => Promise<string | null>
  cliAvailable: () => Promise<boolean>
}

export async function setupAccess(
  config: AccessConfig,
  deps: SetupDeps = { detectVaultRoot: detectVaultRootFromAppConfig, cliAvailable: obsidianCliAvailable },
): Promise<AccessSetup> {
  clearBinaryAvailabilityCache()
  const detected = await deps.detectVaultRoot()
  const vaultRoot = resolveVaultRoot(config.vaultPath, detected)
  const useCli = config.useCli && (await deps.cliAvailable())

  const makeAccess = (root: string, excludeDirs: readonly string[]): VaultAccess => {
    const policy: VaultPolicyInput = {
      excludeDirs,
      windowsCompatible: config.windowsCompatible ?? false,
      writeMode: config.writeMode ?? 'atomic',
      ignoreSambaNoise: config.windowsCompatible ?? true,
    }
    const accessOpts = { watch: config.watchVault ?? false }
    return useCli
      ? new CliAccess(root, policy, accessOpts)
      : new FsAccess(root, policy, accessOpts)
  }

  const access = makeAccess(vaultRoot, config.excludeDirs)
  const primaryClientName = config.clientVaultName?.trim() || undefined
  const primaryName = primaryClientName || path.basename(vaultRoot) || 'default'

  const entries: VaultEntry[] = [{
    name: primaryName,
    vaultRoot,
    access,
    clientVaultName: primaryClientName,
    isDefault: true,
  }]

  for (const extra of config.vaults ?? []) {
    const name = extra.name?.trim()
    const rawPath = extra.path?.trim()
    if (!name || !rawPath) continue
    const extraRoot = path.resolve(rawPath)
    entries.push({
      name,
      vaultRoot: extraRoot,
      access: makeAccess(extraRoot, extra.excludeDirs ?? config.excludeDirs),
      clientVaultName: extra.clientVaultName?.trim() || undefined,
      isDefault: false,
    })
  }

  const registry = new VaultRegistry(entries)
  const companions = await Promise.all(['ob', 'defuddle', 'knap'].map(async tool => (await binaryAvailable(tool)) ? tool : undefined))
  return {
    vaultRoot,
    access,
    registry,
    companions: companions.filter(tool => tool !== undefined),
    clientVaultName: primaryClientName,
  }
}
