import path from 'node:path'
import { normalizeVaultPath } from '../vault-path.js'
import type { DailyNotesSettings } from './config-reader.js'

const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const WEEKDAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/**
 * Formats a Date using common Obsidian / Moment.js tokens.
 * Supports bracket-escaped literals like `[Week] WW` or `YYYY/MM/YYYY-MM-DD`.
 */
export function formatMomentDate(date: Date, format: string): string {
  const tokenRe = /\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|mm|m|ss|s/g
  return format.replace(tokenRe, (token, literal: string | undefined) => {
    if (literal !== undefined) return literal
    switch (token) {
      case 'YYYY': return String(date.getFullYear())
      case 'YY': return String(date.getFullYear()).slice(-2)
      case 'MMMM': return MONTHS_LONG[date.getMonth()]
      case 'MMM': return MONTHS_SHORT[date.getMonth()]
      case 'MM': return pad2(date.getMonth() + 1)
      case 'M': return String(date.getMonth() + 1)
      case 'DD': return pad2(date.getDate())
      case 'D': return String(date.getDate())
      case 'dddd': return WEEKDAYS_LONG[date.getDay()]
      case 'ddd': return WEEKDAYS_SHORT[date.getDay()]
      case 'HH': return pad2(date.getHours())
      case 'H': return String(date.getHours())
      case 'mm': return pad2(date.getMinutes())
      case 'm': return String(date.getMinutes())
      case 'ss': return pad2(date.getSeconds())
      case 's': return String(date.getSeconds())
      default: return token
    }
  })
}

export function parseDateInput(input?: string): Date {
  if (!input) return new Date()
  const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim())
  if (isoDateOnly) {
    return new Date(Number(isoDateOnly[1]), Number(isoDateOnly[2]) - 1, Number(isoDateOnly[3]))
  }
  const parsed = new Date(input)
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid date: ${input}`)
  return parsed
}

export function resolveDailyNotePath(settings: DailyNotesSettings, date: Date = new Date()): string {
  const formatted = normalizeVaultPath(formatMomentDate(date, settings.format || 'YYYY-MM-DD'))
  const withExt = formatted.toLowerCase().endsWith('.md') ? formatted : `${formatted}.md`
  const folder = normalizeVaultPath(settings.folder ?? '').replace(/^\/+|\/+$/g, '')
  return folder ? path.posix.join(folder, withExt) : withExt
}

export function expandObsidianTemplate(
  templateContent: string,
  options: {
    title?: string
    date?: Date
    dateFormat?: string
    timeFormat?: string
    variables?: Record<string, string>
  } = {},
): string {
  const now = options.date ?? new Date()
  const defaultDateFormat = options.dateFormat ?? 'YYYY-MM-DD'
  const defaultTimeFormat = options.timeFormat ?? 'HH:mm'
  const title = options.title ?? ''
  const custom = options.variables ?? {}

  return templateContent.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, expr: string) => {
    if (expr === 'title') return title
    if (expr === 'date') return formatMomentDate(now, defaultDateFormat)
    if (expr === 'time') return formatMomentDate(now, defaultTimeFormat)
    if (expr.startsWith('date:')) return formatMomentDate(now, expr.slice(5).trim())
    if (expr.startsWith('time:')) return formatMomentDate(now, expr.slice(5).trim())
    if (Object.hasOwn(custom, expr)) return custom[expr]
    return match
  })
}
