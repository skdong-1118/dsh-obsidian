import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { registerTool } from './register-tool.js'
import { run } from './spawn.js'
import type { CompanionVaultTarget } from './defuddle.js'

const json = { type: 'boolean', description: 'Request native JSON output.' } as const
const text = (description: string) => ({ type: 'string', description }) as const
const required = (description: string) => ({ ...text(description), required: true }) as const
const commands = {
  'sync-list-local': { json },
  'sync-list-remote': { json },
  'sync-create-remote': { name: required('Remote vault name.'), encryption: { type: 'string', enum: ['standard', 'end-to-end'] }, region: text('Remote region.') },
  'sync-setup': { vault: required('Remote vault name or ID.'), 'device-name': text('Client device name.'), json },
  'sync-status': { json },
  'sync-config': {
    mode: { type: 'string', enum: ['bidirectional', 'pull-only', 'mirror-remote'] },
    'conflict-strategy': { type: 'string', enum: ['merge', 'conflict'] },
    'excluded-folders': text('Comma-separated folders.'), 'file-types': text('Comma-separated attachment types.'),
    configs: text('Comma-separated settings categories.'), 'device-name': text('Client device name.'), json,
  },
  sync: { continuous: { type: 'boolean', description: 'Keep syncing until cancelled.' } },
  'sync-unlink': {},
  'publish-list-sites': { json },
  'publish-create-site': { slug: required('New site slug.'), json },
  'publish-setup': { site: required('Site ID or slug.'), json },
  'publish-config': { includes: text('Comma-separated included folders.'), excludes: text('Comma-separated excluded folders.'), json },
  'publish-site-options': {
    'site-name': text('Published site title.'), 'index-file': text('Home page path.'),
    'default-theme': { type: 'string', enum: ['light', 'dark'] },
    'show-navigation': { type: 'string', enum: ['true', 'false'] }, json,
  },
  publish: {
    yes: { type: 'boolean', description: 'Publish changes. Omit or set false for a dry run.' },
    all: { type: 'boolean', description: 'Also include files without the publish property.' }, json,
  },
  'publish-unlink': {},
} as const satisfies Record<string, ParameterSchemaSpec>

const accountCommands = new Set(['sync-list-local', 'sync-list-remote', 'sync-create-remote', 'publish-list-sites', 'publish-create-site'])

export function registerHeadless(ctx: Context, target: CompanionVaultTarget): (() => void)[] {
  const resolveRoot = typeof target === 'string' ? () => target : target.resolveRoot
  const multiVaultNames = typeof target !== 'string' && target.vaultNames && target.vaultNames.length > 1 ? target.vaultNames : undefined

  return Object.entries(commands).map(([command, parameters]) => {
    const isAccount = accountCommands.has(command)
    const allowTargetVault = Boolean(multiVaultNames && !isAccount && !Object.hasOwn(parameters, 'vault'))
    const fullParams: ParameterSchemaSpec = allowTargetVault
      ? { ...parameters, targetVault: { type: 'string', enum: [...multiVaultNames!], description: `Local configured vault (${multiVaultNames!.join(', ')}).` } }
      : parameters

    return registerTool(ctx, defineTool({
      name: 'obsidian_headless_' + command.replaceAll('-', '_'),
      description: 'Use Obsidian Headless: ob ' + command + (isAccount ? ' (account scope).' : ' for the configured vault.'),
      parameters: fullParams,
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      execute: async (args: any, execution) => {
        const vaultRoot = resolveRoot(allowTargetVault ? args.targetVault : undefined)
        const argv = [command]
        if (!isAccount) argv.push('--path', vaultRoot)
        for (const [key, value] of Object.entries(args)) {
          if (key === 'targetVault' && allowTargetVault) continue
          if (!Object.hasOwn(parameters, key)) throw new Error('Unknown ob parameter: ' + key)
          if (value === true) argv.push('--' + key)
          else if (typeof value === 'string') argv.push('--' + key + '=' + value)
        }
        if (command === 'publish' && !argv.includes('--yes')) argv.push('--dry-run')
        const { stdout, stderr } = await run('ob', argv, { cwd: vaultRoot, signal: execution.signal })
        return stdout || stderr
      },
    }))
  })
}
