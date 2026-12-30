import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { noteTitleFromPath, stripMd } from '../wikilink.js'
import type { IndexedFile, VaultIndex } from '../index/vault-index.js'
import type { JsonValue } from '../json-value.js'
import type { baseFormats } from '../access.js'

interface BaseSortSpec {
  property: string
  direction: 'ASC' | 'DESC'
}

interface BaseViewSpec {
  type: string
  name: string
  filters?: unknown
  order?: string[]
  sort?: BaseSortSpec[]
  limit?: number
}

interface BaseDocSpec {
  filters?: unknown
  formulas?: Record<string, string>
  views?: BaseViewSpec[]
}

interface EvalContext {
  file: IndexedFile
  index: VaultIndex
  formulas: Record<string, string>
  formulaCache: Map<string, unknown>
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function splitTopLevel(expr: string, delimiter: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (depth === 0 && expr.startsWith(delimiter, i)) {
      parts.push(expr.slice(start, i))
      start = i + delimiter.length
      i += delimiter.length - 1
    }
  }
  parts.push(expr.slice(start))
  return parts
}

function findTopLevelOperator(expr: string, operators: readonly string[]): { op: string; index: number } | null {
  let depth = 0
  let quote: string | null = null
  // Scan right-to-left for left-associative binary operators
  for (let i = expr.length - 1; i >= 0; i--) {
    const ch = expr[i]
    if (quote) {
      if (ch === quote && expr[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === ')' || ch === ']') depth++
    else if (ch === '(' || ch === '[') depth--
    else if (depth === 0) {
      for (const op of operators) {
        const start = i - op.length + 1
        if (start > 0 && expr.slice(start, i + 1) === op) {
          // Avoid matching '=' inside '==' / '!=' / '>=' / '<='
          if ((op === '>' || op === '<') && expr[i + 1] === '=') continue
          if (op === '+' || op === '-') {
            const prev = expr.slice(0, start).trimEnd()
            if (!prev || /[+\-*/(&|!=<>?,]$/.test(prev)) continue
          }
          return { op, index: start }
        }
      }
    }
  }
  return null
}

function unwrapParens(expr: string): string {
  const s = expr.trim()
  if (!s.startsWith('(') || !s.endsWith(')')) return s
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0 && i < s.length - 1) return s
    }
  }
  return unwrapParens(s.slice(1, -1))
}

function resolveIdentifier(name: string, ctx: EvalContext): unknown {
  const fm = ctx.file.snapshot?.frontmatter
  const props = isRecord(fm) ? fm : {}

  if (name === 'true') return true
  if (name === 'false') return false
  if (name === 'null') return null
  if (name === 'file.name') return noteTitleFromPath(ctx.file.path)
  if (name === 'file.basename') return noteTitleFromPath(ctx.file.path)
  if (name === 'file.path') return ctx.file.path
  if (name === 'file.ext') return ctx.file.ext
  if (name === 'file.folder') {
    const dir = path.posix.dirname(ctx.file.path)
    return dir === '.' ? '' : dir
  }
  if (name === 'file.size') return ctx.file.size
  if (name === 'file.mtime') return new Date(ctx.file.mtimeMs).toISOString()
  if (name === 'file.tags') return ctx.file.snapshot?.tags ?? []
  if (name === 'file.links') {
    return ctx.index.getOutgoingLinks(ctx.file.path).map((l) => l.resolved ?? l.target)
  }
  if (name.startsWith('formula.')) {
    const formulaName = name.slice(8)
    if (ctx.formulaCache.has(formulaName)) return ctx.formulaCache.get(formulaName)
    const formulaExpr = ctx.formulas[formulaName]
    if (typeof formulaExpr !== 'string') return null
    ctx.formulaCache.set(formulaName, null) // cycle guard
    const evaluated = evalExpr(formulaExpr, ctx)
    ctx.formulaCache.set(formulaName, evaluated)
    return evaluated
  }
  if (name.startsWith('note.')) {
    const key = name.slice(5)
    return Object.hasOwn(props, key) ? props[key] : null
  }
  if (Object.hasOwn(props, name)) return props[name]
  return null
}

function evalMethodCall(targetExpr: string, method: string, argsRaw: string, ctx: EvalContext): unknown {
  const args = argsRaw.trim() === '' ? [] : splitTopLevel(argsRaw, ',').map((a) => evalExpr(a, ctx))
  const targetTrimmed = targetExpr.trim()

  if (targetTrimmed === 'file') {
    if (method === 'inFolder') {
      const folder = String(args[0] ?? '').replace(/^\/+|\/+$/g, '')
      if (!folder) return true
      const fileFolder = path.posix.dirname(ctx.file.path)
      if (fileFolder === '.') return false
      return ctx.index.samePath(fileFolder, folder) ||
        (ctx.index.policy.caseInsensitive
          ? fileFolder.toLowerCase().startsWith(folder.toLowerCase() + '/')
          : fileFolder.startsWith(folder + '/'))
    }
    if (method === 'hasTag') {
      const wanted = args.map((a) => String(a).replace(/^#/, '').toLowerCase())
      const fileTags = (ctx.file.snapshot?.tags ?? []).map((t) => t.toLowerCase())
      return wanted.some((w) => fileTags.some((t) => t === w || t.startsWith(w + '/')))
    }
    if (method === 'hasLink') {
      const target = String(args[0] ?? '')
      const strippedTarget = stripMd(target)
      return ctx.index.getOutgoingLinks(ctx.file.path).some((l) => {
        if (l.resolved && ctx.index.samePath(stripMd(l.resolved), strippedTarget)) return true
        return ctx.index.samePath(stripMd(l.target), strippedTarget)
      })
    }
    if (method === 'hasProperty') {
      const prop = String(args[0] ?? '')
      const fm = ctx.file.snapshot?.frontmatter
      return isRecord(fm) && Object.hasOwn(fm, prop)
    }
  }

  const receiver = evalExpr(targetExpr, ctx)
  if (method === 'isEmpty') {
    if (receiver === null || receiver === undefined) return true
    if (typeof receiver === 'string') return receiver.trim().length === 0
    if (Array.isArray(receiver)) return receiver.length === 0
    return false
  }
  if (method === 'contains') {
    const needle = args[0]
    if (Array.isArray(receiver)) return receiver.some((item) => String(item).toLowerCase() === String(needle).toLowerCase())
    if (typeof receiver === 'string') return receiver.toLowerCase().includes(String(needle ?? '').toLowerCase())
    return false
  }
  if (method === 'containsAny') {
    if (!Array.isArray(receiver)) return false
    const lower = new Set(receiver.map((x) => String(x).toLowerCase()))
    return args.some((a) => lower.has(String(a).toLowerCase()))
  }
  if (method === 'containsAll') {
    if (!Array.isArray(receiver)) return false
    const lower = new Set(receiver.map((x) => String(x).toLowerCase()))
    return args.every((a) => lower.has(String(a).toLowerCase()))
  }
  if (method === 'startsWith') {
    return typeof receiver === 'string' && receiver.toLowerCase().startsWith(String(args[0] ?? '').toLowerCase())
  }
  if (method === 'endsWith') {
    return typeof receiver === 'string' && receiver.toLowerCase().endsWith(String(args[0] ?? '').toLowerCase())
  }
  if (method === 'lower') return typeof receiver === 'string' ? receiver.toLowerCase() : receiver
  if (method === 'upper') return typeof receiver === 'string' ? receiver.toUpperCase() : receiver
  if (method === 'trim') return typeof receiver === 'string' ? receiver.trim() : receiver
  if (method === 'length') {
    if (typeof receiver === 'string' || Array.isArray(receiver)) return receiver.length
    return 0
  }
  return null
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a === null || a === undefined) return -1
  if (b === null || b === undefined) return 1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b)
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })
}

export function evalExpr(raw: string, ctx: EvalContext): unknown {
  const expr = unwrapParens(raw)
  if (!expr) return null

  // Logical OR / AND
  const orMatch = findTopLevelOperator(expr, ['||'])
  if (orMatch) {
    return Boolean(evalExpr(expr.slice(0, orMatch.index), ctx)) || Boolean(evalExpr(expr.slice(orMatch.index + 2), ctx))
  }
  const andMatch = findTopLevelOperator(expr, ['&&'])
  if (andMatch) {
    return Boolean(evalExpr(expr.slice(0, andMatch.index), ctx)) && Boolean(evalExpr(expr.slice(andMatch.index + 2), ctx))
  }

  // Comparisons
  const cmpMatch = findTopLevelOperator(expr, ['==', '!=', '>=', '<=', '>', '<'])
  if (cmpMatch) {
    const left = evalExpr(expr.slice(0, cmpMatch.index), ctx)
    const right = evalExpr(expr.slice(cmpMatch.index + cmpMatch.op.length), ctx)
    switch (cmpMatch.op) {
      case '==': return compareValues(left, right) === 0
      case '!=': return compareValues(left, right) !== 0
      case '>': return compareValues(left, right) > 0
      case '>=': return compareValues(left, right) >= 0
      case '<': return compareValues(left, right) < 0
      case '<=': return compareValues(left, right) <= 0
    }
  }

  // Arithmetic + / -
  const addMatch = findTopLevelOperator(expr, ['+', '-'])
  if (addMatch) {
    const left = evalExpr(expr.slice(0, addMatch.index), ctx)
    const right = evalExpr(expr.slice(addMatch.index + 1), ctx)
    if (addMatch.op === '+') {
      if (typeof left === 'number' && typeof right === 'number') return left + right
      return `${left ?? ''}${right ?? ''}`
    }
    return Number(left ?? 0) - Number(right ?? 0)
  }

  // Arithmetic * / /
  const mulMatch = findTopLevelOperator(expr, ['*', '/'])
  if (mulMatch) {
    const left = Number(evalExpr(expr.slice(0, mulMatch.index), ctx) ?? 0)
    const right = Number(evalExpr(expr.slice(mulMatch.index + 1), ctx) ?? 0)
    return mulMatch.op === '*' ? left * right : (right === 0 ? null : left / right)
  }

  // Unary NOT
  if (expr.startsWith('!')) {
    return !evalExpr(expr.slice(1), ctx)
  }

  // String literal
  if ((expr.startsWith('"') && expr.endsWith('"')) || (expr.startsWith("'") && expr.endsWith("'"))) {
    return expr.slice(1, -1).replace(/\\(["'\\])/g, '$1')
  }

  // Number literal
  if (/^-?\d+(?:\.\d+)?$/.test(expr)) {
    return Number(expr)
  }

  // Function call: if(cond, a, b), min(...), max(...), round(n, digits)
  const fnMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)\(([\s\S]*)\)$/.exec(expr)
  if (fnMatch) {
    const [, fnName, argsRaw] = fnMatch
    const args = argsRaw.trim() === '' ? [] : splitTopLevel(argsRaw, ',')
    if (fnName === 'if' && args.length >= 2) {
      return evalExpr(args[0], ctx) ? evalExpr(args[1], ctx) : (args[2] ? evalExpr(args[2], ctx) : null)
    }
    if (fnName === 'round' && args.length >= 1) {
      const val = Number(evalExpr(args[0], ctx) ?? 0)
      const digits = args[1] ? Number(evalExpr(args[1], ctx) ?? 0) : 0
      const factor = 10 ** digits
      return Math.round(val * factor) / factor
    }
    if (fnName === 'number' && args.length >= 1) return Number(evalExpr(args[0], ctx) ?? 0)
    if (fnName === 'string' && args.length >= 1) return String(evalExpr(args[0], ctx) ?? '')
  }

  // Method call: receiver.method(args)
  if (expr.endsWith(')')) {
    // Find the matching '(' for the trailing ')'
    let depth = 0
    let quote: string | null = null
    let openIdx = -1
    for (let i = expr.length - 1; i >= 0; i--) {
      const ch = expr[i]
      if (quote) {
        if (ch === quote && expr[i - 1] !== '\\') quote = null
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; continue }
      if (ch === ')') depth++
      else if (ch === '(') {
        depth--
        if (depth === 0) { openIdx = i; break }
      }
    }
    if (openIdx > 0) {
      const beforeParen = expr.slice(0, openIdx)
      const dotIdx = beforeParen.lastIndexOf('.')
      if (dotIdx > 0) {
        const receiverExpr = beforeParen.slice(0, dotIdx)
        const methodName = beforeParen.slice(dotIdx + 1).trim()
        const argsRaw = expr.slice(openIdx + 1, -1)
        return evalMethodCall(receiverExpr, methodName, argsRaw, ctx)
      }
    }
  }

  return resolveIdentifier(expr, ctx)
}

function evalFilterTree(node: unknown, ctx: EvalContext): boolean {
  if (node === undefined || node === null) return true
  if (typeof node === 'string') return Boolean(evalExpr(node, ctx))
  if (Array.isArray(node)) return node.every((child) => evalFilterTree(child, ctx))
  if (isRecord(node)) {
    if (Array.isArray(node.and)) return node.and.every((child) => evalFilterTree(child, ctx))
    if (Array.isArray(node.or)) return node.or.some((child) => evalFilterTree(child, ctx))
    if (node.not !== undefined) {
      return Array.isArray(node.not)
        ? !node.not.some((child) => evalFilterTree(child, ctx))
        : !evalFilterTree(node.not, ctx)
    }
  }
  return true
}

function toJsonValue(value: unknown): JsonValue {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map(toJsonValue)
  if (isRecord(value)) {
    const out: Record<string, JsonValue> = {}
    for (const [k, v] of Object.entries(value)) out[k] = toJsonValue(v)
    return out
  }
  return String(value)
}

function csvCell(value: unknown): string {
  const s = Array.isArray(value) ? value.join(', ') : String(value ?? '')
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

function formatRows(
  rows: Record<string, JsonValue>[],
  columns: string[],
  format: typeof baseFormats[number],
): JsonValue[] | string {
  if (format === 'json') return rows
  if (format === 'paths') return rows.map((r) => String(r['file.path'] ?? r.path ?? '')).join('\n')
  if (format === 'csv' || format === 'tsv') {
    const sep = format === 'csv' ? ',' : '\t'
    const header = columns.map(csvCell).join(sep)
    const body = rows.map((r) => columns.map((c) => csvCell(r[c])).join(sep))
    return [header, ...body].join('\n')
  }
  // Markdown table
  const header = `| ${columns.join(' | ')} |`
  const divider = `| ${columns.map(() => '---').join(' | ')} |`
  const body = rows.map((r) => `| ${columns.map((c) => String(r[c] ?? '').replace(/\|/g, '\\|')).join(' | ')} |`)
  return [header, divider, ...body].join('\n')
}

export function queryBaseDocument(
  baseYamlContent: string,
  index: VaultIndex,
  options: { view?: string; format?: typeof baseFormats[number] } = {},
): JsonValue[] | string {
  const parsed: unknown = parseYaml(baseYamlContent)
  if (!isRecord(parsed)) throw new Error('Expected a top-level object in .base file')
  const doc = parsed as BaseDocSpec
  const views = Array.isArray(doc.views) ? doc.views : []
  const view = options.view
    ? views.find((v) => v.name === options.view)
    : views[0]
  if (options.view && !view) throw new Error(`Base view not found: ${options.view}`)

  const formulas: Record<string, string> = isRecord(doc.formulas)
    ? Object.fromEntries(Object.entries(doc.formulas).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {}

  const candidates = index.getMarkdownFiles()
  const matched: Array<{ file: IndexedFile; ctx: EvalContext }> = []

  for (const file of candidates) {
    const ctx: EvalContext = { file, index, formulas, formulaCache: new Map() }
    if (!evalFilterTree(doc.filters, ctx)) continue
    if (view && !evalFilterTree(view.filters, ctx)) continue
    matched.push({ file, ctx })
  }

  const sorts = view?.sort ?? []
  matched.sort((a, b) => {
    for (const sort of sorts) {
      const va = resolveIdentifier(sort.property, a.ctx)
      const vb = resolveIdentifier(sort.property, b.ctx)
      const cmp = compareValues(va, vb)
      if (cmp !== 0) return sort.direction === 'DESC' ? -cmp : cmp
    }
    return a.file.path.localeCompare(b.file.path)
  })

  const limited = typeof view?.limit === 'number' && view.limit > 0 ? matched.slice(0, view.limit) : matched
  const columns = Array.isArray(view?.order) && view.order.length > 0
    ? view.order.map(String)
    : ['file.name', 'file.path']

  const rows: Record<string, JsonValue>[] = limited.map(({ file, ctx }) => {
    const row: Record<string, JsonValue> = {}
    if (!columns.includes('file.path')) row['file.path'] = file.path
    for (const col of columns) {
      row[col] = toJsonValue(resolveIdentifier(col, ctx))
    }
    return row
  })

  return formatRows(rows, columns, options.format ?? 'json')
}
