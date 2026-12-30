import path from 'node:path'
import { readFile } from 'node:fs/promises'

export interface ObsidianAppSettings {
  newLinkFormat: 'shortest' | 'relative' | 'absolute'
  useMarkdownLinks: boolean
  attachmentFolderPath?: string
  newFileLocation?: string
  newFileFolderPath?: string
}

export interface DailyNotesSettings {
  folder: string
  format: string
  template?: string
}

export interface TemplatesSettings {
  folder?: string
  dateFormat: string
  timeFormat: string
}

export interface ObsidianVaultConfig {
  app: ObsidianAppSettings
  dailyNotes: DailyNotesSettings
  templates: TemplatesSettings
  propertyTypes: Record<string, string>
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export async function readObsidianConfig(vaultRoot: string): Promise<ObsidianVaultConfig> {
  const obsidianDir = path.join(vaultRoot, '.obsidian')
  const [appJson, dailyJson, templatesJson, typesJson] = await Promise.all([
    readJsonFile(path.join(obsidianDir, 'app.json')),
    readJsonFile(path.join(obsidianDir, 'daily-notes.json')),
    readJsonFile(path.join(obsidianDir, 'templates.json')),
    readJsonFile(path.join(obsidianDir, 'types.json')),
  ])

  const rawLinkFormat = appJson?.newLinkFormat
  const newLinkFormat: ObsidianAppSettings['newLinkFormat'] =
    rawLinkFormat === 'relative' || rawLinkFormat === 'absolute' ? rawLinkFormat : 'shortest'

  const propertyTypes: Record<string, string> = {}
  const rawTypes = typesJson?.types
  if (rawTypes && typeof rawTypes === 'object' && !Array.isArray(rawTypes)) {
    for (const [k, v] of Object.entries(rawTypes)) {
      if (typeof v === 'string') propertyTypes[k] = v
    }
  }

  return {
    app: {
      newLinkFormat,
      useMarkdownLinks: appJson?.useMarkdownLinks === true,
      attachmentFolderPath: asString(appJson?.attachmentFolderPath),
      newFileLocation: asString(appJson?.newFileLocation),
      newFileFolderPath: asString(appJson?.newFileFolderPath),
    },
    dailyNotes: {
      folder: asString(dailyJson?.folder) ?? '',
      format: asString(dailyJson?.format) ?? 'YYYY-MM-DD',
      template: asString(dailyJson?.template),
    },
    templates: {
      folder: asString(templatesJson?.folder),
      dateFormat: asString(templatesJson?.dateFormat) ?? 'YYYY-MM-DD',
      timeFormat: asString(templatesJson?.timeFormat) ?? 'HH:mm',
    },
    propertyTypes,
  }
}
