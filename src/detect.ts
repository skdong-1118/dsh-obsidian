import { detectVaultRootFromAppConfig, resolveVaultRoot } from './vault-path.js'
import { binaryAvailable, clearBinaryAvailabilityCache, run } from './spawn.js'
import { FsAccess } from './fs-access.js'
import { CliAccess } from './cli-access.js'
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

export interface AccessConfig {
  vaultPath?: string
  useCli: boolean
  excludeDirs: string[]
  windowsCompatible?: boolean
  writeMode?: WriteMode
  watchVault?: boolean
  clientVaultName?: string
}

export interface AccessSetup {
  vaultRoot: string
  access: VaultAccess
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
  const policy: VaultPolicyInput = {
    excludeDirs: config.excludeDirs,
    windowsCompatible: config.windowsCompatible ?? false,
    writeMode: config.writeMode ?? 'atomic',
    ignoreSambaNoise: config.windowsCompatible ?? true,
  }
  const accessOpts = { watch: config.watchVault ?? false }
  const access = useCli
    ? new CliAccess(vaultRoot, policy, accessOpts)
    : new FsAccess(vaultRoot, policy, accessOpts)
  const companions = await Promise.all(['ob', 'defuddle', 'knap'].map(async tool => (await binaryAvailable(tool)) ? tool : undefined))
  return {
    vaultRoot,
    access,
    companions: companions.filter(tool => tool !== undefined),
    clientVaultName: config.clientVaultName?.trim() || undefined,
  }
}
