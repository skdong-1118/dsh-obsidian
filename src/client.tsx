import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { useState, type FormEvent, type ReactNode } from 'react'

const slot = 'plugins.row.config'
const namespace = 'dshObsidian'
const en = {
  summary: 'Connect DSH to a local Obsidian vault (Linux Headless & Samba-friendly).',
  vaultPath: 'Vault path',
  vaultHint: 'Absolute path on the DSH host. Leave blank to use DSH_OBSIDIAN_VAULT_PATH or auto-detect from obsidian.json.',
  windowsCompatible: 'Windows / Samba compatibility mode',
  windowsCompatibleHint: 'Block Windows-illegal filenames and case collisions on Linux, preserve CRLF and POSIX permissions, and ignore Samba noise files.',
  watchVault: 'Live incremental vault indexing',
  watchVaultHint: 'Watch the local filesystem so external edits (e.g. from Windows Obsidian over Samba) update the in-memory index automatically.',
  writeMode: 'File write mode',
  writeModeHint: 'Use "atomic" (temp file + rename preserving permissions) or "in-place" if your Samba share enforces strict file locks.',
  clientVaultName: 'Client Obsidian vault name (optional)',
  clientVaultNameHint: 'Vault name shown in your desktop Obsidian (e.g. on Windows) to append clickable obsidian:// open links in responses.',
  useCli: 'Enable Obsidian desktop CLI tools',
  workspaceOnly: 'Show tools only in vault workspaces',
  excludeDirs: 'Excluded directories',
  excludeHint: 'One directory per line. Leave blank to exclude none.',
  unavailable: 'Configuration is unavailable for this profile.',
  loading: 'Loading configuration…',
  readOnly: 'This profile is read-only.',
  save: 'Save configuration',
  saving: 'Saving…',
  saved: 'Configuration saved.',
  failed: 'Could not save the configuration.',
  conflict: 'The configuration changed. Discard your edits to load the latest values.',
  discard: 'Discard edits',
}
const zh: typeof en = {
  summary: '将 DSH 连接到本地 Obsidian 笔记库（针对 Linux 无头运行与 Samba 跨端访问优化）。',
  vaultPath: 'Vault 路径',
  vaultHint: 'DSH 宿主机上的绝对路径。留空则尝试环境变量 DSH_OBSIDIAN_VAULT_PATH 或自动探测 obsidian.json。',
  windowsCompatible: 'Windows / Samba 兼容模式',
  windowsCompatibleHint: '在 Linux 上也拦截 Windows 非法文件名与大小写冲突，保留 CRLF 换行与 POSIX 权限，并忽略 Samba 杂项文件。',
  watchVault: '实时增量内存索引',
  watchVaultHint: '监听本地文件系统变更，自动感知外部（如 Windows Obsidian 经 Samba）对笔记的修改。',
  writeMode: '文件写入模式',
  writeModeHint: '默认 "atomic"（临时文件原子替换并保留权限）；若 Samba 锁策略严格可切换为 "in-place" 原地写入。',
  clientVaultName: '客户端 Obsidian 库名（可选）',
  clientVaultNameHint: '填写你桌面端（如 Windows）Obsidian 中的库名称，工具输出将附带可点击的 obsidian:// 跳转链接。',
  useCli: '启用 Obsidian 桌面 CLI 工具',
  workspaceOnly: '仅在 vault 工作区中提供工具',
  excludeDirs: '排除目录',
  excludeHint: '每行填写一个目录。留空则不排除任何目录。',
  unavailable: '当前 profile 的配置不可用。',
  loading: '正在加载配置…',
  readOnly: '当前 profile 为只读。',
  save: '保存配置',
  saving: '正在保存…',
  saved: '配置已保存。',
  failed: '配置保存失败。',
  conflict: '配置已发生变化。请放弃当前编辑以加载最新值。',
  discard: '放弃编辑',
}
type Translate = (key: keyof typeof en) => string
type ConfigValue = {
  vaultPath?: string
  useCli: boolean
  vaultWorkspaceOnly: boolean
  windowsCompatible?: boolean
  writeMode?: 'atomic' | 'in-place'
  watchVault?: boolean
  clientVaultName?: string
  excludeDirs: string[]
}
type Operation = { op: 'set'; path: string[]; value: string | boolean | string[] }
interface HostForm {
  state: {
    status: 'loading' | 'ready' | 'unavailable'
    value?: ConfigValue
    revision?: number
    writable: boolean
  }
  mutate(ops: Operation[], revision: number): Promise<boolean>
}
interface SlotProps {
  view: 'summary' | 'page'
  form?: HostForm
  t: Translate
}
interface ClientContext {
  effect(setup: () => () => void): void
  locale: { register(name: string, dictionaries: { en: typeof en; zh: typeof zh }): () => void }
  slots: {
    inject(name: typeof slot, register: () => () => void): void
    register(options: { name: typeof slot; key: string; locale: string }, render: (props: SlotProps) => ReactNode): () => void
  }
}

export const inject = ['slots', 'locale']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(namespace, { en, zh }))
  ctx.slots.inject(slot, () => ctx.slots.register(
    { name: slot, key: 'dsh-obsidian#obsidian', locale: namespace },
    ({ view, form, t }) => view === 'summary' ? t('summary') : <Settings form={form} t={t} />,
  ))
}

type Fields = {
  vaultPath: string
  useCli: boolean
  vaultWorkspaceOnly: boolean
  windowsCompatible: boolean
  writeMode: 'atomic' | 'in-place'
  watchVault: boolean
  clientVaultName: string
  excludeDirs: string
}
type Draft = { revision: number; changes: Partial<Fields> }

function Settings({ form, t }: { form?: HostForm; t: Translate }) {
  const [draft, setDraft] = useState<Draft>()
  const [status, setStatus] = useState<'saving' | 'saved' | 'failed'>()
  const state = form?.state
  if (state?.status === 'loading') return <p role="status">{t('loading')}</p>
  if (form === undefined || state?.status !== 'ready' || state.value === undefined || state.revision === undefined) {
    return <p role="status">{t('unavailable')}</p>
  }

  const { revision, value } = state
  const fields: Fields = {
    vaultPath: value.vaultPath ?? '',
    useCli: value.useCli,
    vaultWorkspaceOnly: value.vaultWorkspaceOnly,
    windowsCompatible: value.windowsCompatible ?? true,
    writeMode: value.writeMode ?? 'atomic',
    watchVault: value.watchVault ?? true,
    clientVaultName: value.clientVaultName ?? '',
    excludeDirs: value.excludeDirs.join('\n'),
    ...draft?.changes,
  }
  const conflict = draft !== undefined && draft.revision !== revision
  const disabled = !state.writable || status === 'saving'

  function edit<K extends keyof Fields>(field: K, val: Fields[K]): void {
    setDraft(previous => ({ revision: previous?.revision ?? revision, changes: { ...previous?.changes, [field]: val } }))
    setStatus(undefined)
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (draft === undefined || conflict || disabled || form === undefined) return
    const ops: Operation[] = Object.entries(draft.changes).map(([key, val]) => ({
      op: 'set', path: [key], value: key === 'excludeDirs' ? fields.excludeDirs.split(/\r?\n/).filter(Boolean) : val,
    }))
    setStatus('saving')
    try {
      if (await form.mutate(ops, draft.revision)) {
        setDraft(undefined)
        setStatus('saved')
      } else {
        setStatus('failed')
      }
    } catch {
      setStatus('failed')
    }
  }

  const fieldStyle = { display: 'grid', gap: 6 }
  const switchStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }
  const controlStyle = {
    padding: 8, font: 'inherit', color: 'inherit',
    background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l4)',
    borderRadius: 'var(--dsw-radius-md)',
  }

  return <form onSubmit={event => { void save(event) }} style={{ display: 'grid', gap: 16 }}>
    <label style={fieldStyle}>
      <span>{t('vaultPath')}</span>
      <Input value={fields.vaultPath} disabled={disabled} onChange={event => edit('vaultPath', event.target.value)} />
      <small>{t('vaultHint')}</small>
    </label>
    <div style={fieldStyle}>
      <div style={switchStyle}>
        <span>{t('windowsCompatible')}</span>
        <Switch label={t('windowsCompatible')} checked={fields.windowsCompatible} disabled={disabled} onChange={val => edit('windowsCompatible', val)} />
      </div>
      <small>{t('windowsCompatibleHint')}</small>
    </div>
    <div style={fieldStyle}>
      <div style={switchStyle}>
        <span>{t('watchVault')}</span>
        <Switch label={t('watchVault')} checked={fields.watchVault} disabled={disabled} onChange={val => edit('watchVault', val)} />
      </div>
      <small>{t('watchVaultHint')}</small>
    </div>
    <label style={fieldStyle}>
      <span>{t('writeMode')}</span>
      <select value={fields.writeMode} disabled={disabled} style={controlStyle}
        onChange={event => edit('writeMode', event.target.value === 'in-place' ? 'in-place' : 'atomic')}>
        <option value="atomic">atomic</option>
        <option value="in-place">in-place</option>
      </select>
      <small>{t('writeModeHint')}</small>
    </label>
    <label style={fieldStyle}>
      <span>{t('clientVaultName')}</span>
      <Input value={fields.clientVaultName} disabled={disabled} onChange={event => edit('clientVaultName', event.target.value)} />
      <small>{t('clientVaultNameHint')}</small>
    </label>
    <div style={switchStyle}>
      <span>{t('useCli')}</span>
      <Switch label={t('useCli')} checked={fields.useCli} disabled={disabled} onChange={val => edit('useCli', val)} />
    </div>
    <div style={switchStyle}>
      <span>{t('workspaceOnly')}</span>
      <Switch label={t('workspaceOnly')} checked={fields.vaultWorkspaceOnly} disabled={disabled} onChange={val => edit('vaultWorkspaceOnly', val)} />
    </div>
    <label style={fieldStyle}>
      <span>{t('excludeDirs')}</span>
      <textarea rows={4} value={fields.excludeDirs} disabled={disabled} onChange={event => edit('excludeDirs', event.target.value)}
        style={{ ...controlStyle, resize: 'vertical' }} />
      <small>{t('excludeHint')}</small>
    </label>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      <Button type="submit" variant="primary" disabled={disabled || draft === undefined || conflict}>
        {t(status === 'saving' ? 'saving' : 'save')}
      </Button>
      {draft !== undefined && <Button variant="outline" disabled={status === 'saving'} onClick={() => {
        setDraft(undefined)
        setStatus(undefined)
      }}>{t('discard')}</Button>}
    </div>
    {(!state.writable || conflict || status === 'saved' || status === 'failed') && <p role="status">
      {t(!state.writable ? 'readOnly' : conflict ? 'conflict' : status === 'saved' ? 'saved' : 'failed')}
    </p>}
  </form>
}
