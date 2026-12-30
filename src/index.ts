import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import z from '@deepseek-ai/schemastery'
import { isWorkspaceAllowed } from './workspace.js'
import { setupAccess, type AccessSetup, type AdditionalVaultConfig } from './detect.js'
import { registerTools } from './tools.js'
import { VaultNotConfiguredError } from './vault-path.js'
import type { WriteMode } from './storage/policy.js'

export const name = 'dsh-obsidian'
export const inject = ['tools', 'agents']

const additionalVaultSchema = z.object({
  name: z.string().required().description('Unique vault alias used in tool calls'),
  path: z.string().required().description('Absolute path to this vault on the DSH host'),
  clientVaultName: z.string().default('').description('Optional client-side Obsidian vault name for obsidian:// links'),
})

const schema = z.object({
  vaultPath: z.string().default('').description('Absolute path to the primary Obsidian vault; leave empty to use DSH_OBSIDIAN_VAULT_PATH or auto-detect from obsidian.json'),
  vaults: z.array(additionalVaultSchema).default([]).description('Additional named vaults accessible via the optional `vault` parameter'),
  useCli: z.boolean().default(false).description('Enable Obsidian desktop CLI tools when the desktop app is running on the same host'),
  vaultWorkspaceOnly: z.boolean().default(false).description('Expose Obsidian tools only to agents whose session working directory is inside a configured vault or allowedWorkspaces'),
  allowedWorkspaces: z.array(z.string()).default([]).description('Additional workspace directories (e.g. Linux code repos over SSH) allowed to use Obsidian tools when vaultWorkspaceOnly is enabled'),
  windowsCompatible: z.boolean().default(true).description('Enforce Windows/Samba-safe filenames, case-collision protection, CRLF preservation, and Samba noise filtering even when running on Linux'),
  writeMode: z.union([z.const('atomic'), z.const('in-place')]).default('atomic').description('File write strategy: atomic temp+rename preserving POSIX mode, or in-place write for strict SMB locks'),
  watchVault: z.boolean().default(true).description('Watch the vault filesystem for live incremental indexing (picks up external Samba/Windows edits automatically)'),
  clientVaultName: z.string().default('').description('Optional Obsidian vault name on your client machine (e.g. Windows) to emit clickable obsidian:// links'),
  excludeDirs: z.array(z.string()).default(['.obsidian', '.git', '.trash']).description('Directories excluded from search, indexing, and file listing'),
})

type Cfg = {
  vaultPath?: string
  vaults?: readonly AdditionalVaultConfig[]
  useCli: boolean
  vaultWorkspaceOnly?: boolean
  allowedWorkspaces?: readonly string[]
  windowsCompatible?: boolean
  writeMode?: WriteMode
  watchVault?: boolean
  clientVaultName?: string
  excludeDirs: readonly string[]
}
type LiveCfg = { get(): Cfg }

// Older DSH releases pass a plain config and still load the host plugin.
export const Config = 'volatile' in schema && typeof schema.volatile === 'function'
  ? schema.volatile() as z<Schemastery.TypeS<typeof schema>, LiveCfg>
  : schema

declare module '@deepseek-ai/cordis' {
  interface Events {
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

function registerVaultTools(
  ctx: Context,
  { vaultRoot, access, registry, companions, clientVaultName }: AccessSetup,
  workspaceOnly?: boolean,
  allowedWorkspaces: readonly string[] = [],
): () => void {
  const toolOptions = { clientVaultName, registry }
  if (!workspaceOnly) return registerTools(ctx, access, companions, toolOptions)

  const vaultRoots = registry ? registry.vaultRoots : [vaultRoot]
  const registrations = new Map<Agent, () => void>()
  const registerForAgent = (agent: Agent) => {
    if (registrations.has(agent) || !isWorkspaceAllowed(vaultRoots, allowedWorkspaces, agent.session.header.cwd)) return
    registrations.set(agent, registerTools(agent.ctx, access, companions, toolOptions))
  }
  const onCreated = ctx.on('agent/created', ({ agent }) => {
    registerForAgent(agent)
    return undefined
  })
  const onDisposed = ctx.on('agent/disposed', ({ agent }) => { registrations.delete(agent) })
  for (const agent of ctx.agents.list()) registerForAgent(agent)
  return () => {
    onCreated()
    onDisposed()
    for (const unregister of registrations.values()) unregister()
  }
}

export async function apply(ctx: Context, source: Cfg | LiveCfg): Promise<void> {
  const live = 'get' in source
  let unregister: (() => void) | undefined
  let disposeAccess: (() => void) | undefined
  let generation = 0

  const teardown = () => {
    unregister?.()
    unregister = undefined
    disposeAccess?.()
    disposeAccess = undefined
  }

  const refresh = async () => {
    const request = ++generation
    teardown()
    const config = live ? source.get() : source
    try {
      const setup = await setupAccess({
        vaultPath: config.vaultPath,
        vaults: config.vaults,
        useCli: config.useCli,
        excludeDirs: [...config.excludeDirs],
        windowsCompatible: config.windowsCompatible,
        writeMode: config.writeMode,
        watchVault: config.watchVault,
        clientVaultName: config.clientVaultName,
      })
      if (request !== generation) {
        if (setup.registry) setup.registry.dispose()
        else setup.access.dispose?.()
        return
      }
      disposeAccess = () => {
        if (setup.registry) setup.registry.dispose()
        else setup.access.dispose?.()
      }
      unregister = registerVaultTools(ctx, setup, config.vaultWorkspaceOnly, config.allowedWorkspaces)
      ctx.logger.info('Using Obsidian vault %s', setup.vaultRoot)
    } catch (error) {
      if (request !== generation) return
      if (!live || !(error instanceof VaultNotConfiguredError)) throw error
      ctx.logger.warn(error.message)
    }
  }

  ctx.effect(() => () => {
    ++generation
    teardown()
  })
  if (live) ctx.on('loader/volatile-update', () => {
    void refresh().catch(error => ctx.logger.error(error))
  })
  await refresh()
}
