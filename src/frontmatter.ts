import { parse as parseYaml, parseDocument, isMap } from 'yaml'
import type { Document } from 'yaml'
import type { JsonValue } from './json-value.js'

export interface ParsedNote {
  data: JsonValue | null
  raw: string | null
  body: string
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

function detectEnding(content: string): '\n' | '\r\n' {
  const crlf = content.indexOf('\r\n')
  if (crlf === -1) return '\n'
  const lf = content.indexOf('\n')
  return lf === crlf + 1 ? '\r\n' : '\n'
}

export function parseFrontmatter(content: string): ParsedNote {
  const match = FRONTMATTER_RE.exec(content)
  if (!match) return { data: null, raw: null, body: content }
  const raw = match[1]
  let data: JsonValue | null = null
  try {
    const parsed = parseYaml(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data = parsed as JsonValue
    }
  } catch {
    data = null
  }
  return { data, raw, body: content.slice(match[0].length) }
}

export function setFrontmatterProperty(content: string, key: string, value: JsonValue): string {
  return updateFrontmatterProperties(content, { [key]: value }, [])
}

export function deleteFrontmatterProperty(content: string, key: string): string {
  return updateFrontmatterProperties(content, {}, [key])
}

export function updateFrontmatterProperties(
  content: string,
  set: Record<string, JsonValue> = {},
  remove: readonly string[] = [],
): string {
  const { data, raw, body } = parseFrontmatter(content)
  assertEditableFrontmatter(data, raw)
  const setEntries = Object.entries(set)
  if (raw === null && setEntries.length === 0) return content
  const doc = parseDocument(raw ?? '')
  for (const [key, value] of setEntries) doc.set(key, value)
  for (const key of remove) doc.delete(key)
  return renderDocument(doc, body, detectEnding(content))
}

function assertEditableFrontmatter(data: JsonValue | null, raw: string | null): void {
  if (data === null && raw !== null) {
    throw new Error('cannot modify a note whose frontmatter is not a YAML object')
  }
}

function renderDocument(doc: Document, body: string, eol: '\n' | '\r\n'): string {
  const contents = doc.contents
  if (contents === null || (isMap(contents) && contents.items.length === 0)) return body
  const yamlText = doc.toString().replace(/\r?\n$/, '').replace(/\r?\n/g, eol)
  return `---${eol}${yamlText}${eol}---${eol}${body}`
}
