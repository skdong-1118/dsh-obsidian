import { expandObsidianTemplate } from './daily.js'
import type { VaultIndex } from '../index/vault-index.js'
import type { VaultStore } from '../storage/fs-store.js'
import type { TemplatesSettings } from './config-reader.js'
import { noteTitleFromPath } from '../wikilink.js'

export interface TemplateRef {
  name: string
  path: string
}

export async function listVaultTemplates(index: VaultIndex, settings: TemplatesSettings): Promise<TemplateRef[]> {
  if (!settings.folder) return []
  const notes = index.listFiles(settings.folder, 500, 'md')
  return notes.map((note) => ({ name: note.title, path: note.path }))
}

export async function resolveTemplatePath(
  index: VaultIndex,
  settings: TemplatesSettings,
  templateNameOrPath: string,
): Promise<string> {
  const direct = index.getFile(templateNameOrPath) ?? index.getFile(`${templateNameOrPath}.md`)
  if (direct) return direct.path
  if (settings.folder) {
    const folder = settings.folder.replace(/^\/+|\/+$/g, '')
    const candidate = `${folder}/${templateNameOrPath}`
    const nested = index.getFile(candidate) ?? index.getFile(`${candidate}.md`)
    if (nested) return nested.path
  }
  throw new Error(`Template not found: ${templateNameOrPath}`)
}

export async function renderVaultTemplate(
  store: VaultStore,
  index: VaultIndex,
  settings: TemplatesSettings,
  templateNameOrPath: string,
  options: { title?: string; date?: Date; variables?: Record<string, string> } = {},
): Promise<{ templatePath: string; rendered: string }> {
  const templatePath = await resolveTemplatePath(index, settings, templateNameOrPath)
  const stored = await store.readText(templatePath)
  const rendered = expandObsidianTemplate(stored.content, {
    title: options.title ?? noteTitleFromPath(templatePath),
    date: options.date,
    dateFormat: settings.dateFormat,
    timeFormat: settings.timeFormat,
    variables: options.variables,
  })
  return { templatePath, rendered }
}
