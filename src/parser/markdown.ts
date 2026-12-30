import { parser } from '@lezer/markdown'
import { parseFrontmatter } from '../frontmatter.js'
import { detectLineEnding } from '../storage/fs-store.js'
import type { JsonValue } from '../json-value.js'

export interface TextRange {
  from: number
  to: number
}

export interface HeadingNode {
  level: number
  text: string
  line: number
  from: number
  to: number
  /** Exclusive end offset of the section owned by this heading (up to next heading of <= level or EOF). */
  sectionEnd: number
}

export interface ParsedWikiLink {
  target: string
  raw: string
  embed: boolean
  subpath?: string
  alias?: string
  from: number
  to: number
  targetFrom: number
  targetTo: number
  line: number
  snippet: string
}

export interface ParsedMarkdownLink {
  target: string
  rawTarget: string
  text: string
  embed: boolean
  subpath?: string
  from: number
  to: number
  targetFrom: number
  targetTo: number
  line: number
}

export interface ParsedTask {
  line: number
  status: string
  completed: boolean
  text: string
  from: number
  to: number
  heading?: string
}

export interface WordCountStats {
  words: number
  characters: number
  lines: number
}

export interface NoteSnapshot {
  frontmatter: JsonValue | null
  frontmatterRaw: string | null
  bodyStart: number
  bodyStartLine: number
  lineEnding: '\n' | '\r\n'
  hasMixedLineEndings: boolean
  previewLine: string
  previewLineNo: number
  headings: HeadingNode[]
  wikilinks: ParsedWikiLink[]
  markdownLinks: ParsedMarkdownLink[]
  tags: string[]
  aliases: string[]
  tasks: ParsedTask[]
  wordCount: WordCountStats
}

const IGNORED_NODE_TYPES = new Set(['CodeBlock', 'FencedCode', 'InlineCode', 'Comment', 'CommentBlock'])
const HEADING_NODE_LEVELS: Record<string, number> = {
  ATXHeading1: 1, ATXHeading2: 2, ATXHeading3: 3, ATXHeading4: 4, ATXHeading5: 5, ATXHeading6: 6,
  SetextHeading1: 1, SetextHeading2: 2,
}

function buildLineStarts(content: string): number[] {
  const starts = [0]
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function lineAtOffset(lineStarts: readonly number[], offset: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lineStarts[mid] <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return Math.max(1, hi + 1)
}

function isInsideRanges(ranges: readonly TextRange[], start: number, end: number): boolean {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const r = ranges[mid]
    if (r.to <= start) lo = mid + 1
    else if (r.from >= end) hi = mid - 1
    else return true
  }
  return false
}

function isEscaped(content: string, index: number): boolean {
  let backslashes = 0
  while (index - backslashes - 1 >= 0 && content[index - backslashes - 1] === '\\') backslashes++
  return backslashes % 2 === 1
}

function extractFrontmatterStringList(data: JsonValue | null, keys: readonly string[]): string[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return []
  const record = data as Record<string, unknown>
  const out: string[] = []
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string') {
      const cleaned = val.trim()
      if (cleaned) out.push(cleaned)
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          const cleaned = item.trim()
          if (cleaned) out.push(cleaned)
        }
      }
    }
  }
  return out
}

function computeObsidianCommentRanges(content: string, bodyStart: number, codeRanges: readonly TextRange[]): TextRange[] {
  const comments: TextRange[] = []
  const markerRe = /%%/g
  markerRe.lastIndex = bodyStart
  let openAt: number | null = null
  for (const match of content.matchAll(markerRe)) {
    const idx = match.index
    if (idx < bodyStart) continue
    if (isInsideRanges(codeRanges, idx, idx + 2) || isEscaped(content, idx)) continue
    if (openAt === null) {
      openAt = idx
    } else {
      comments.push({ from: openAt, to: idx + 2 })
      openAt = null
    }
  }
  if (openAt !== null) {
    comments.push({ from: openAt, to: content.length })
  }
  return comments
}

function mergeRanges(a: readonly TextRange[], b: readonly TextRange[]): TextRange[] {
  const all = [...a, ...b].sort((x, y) => x.from - y.from || x.to - y.to)
  const merged: TextRange[] = []
  for (const range of all) {
    const prev = merged[merged.length - 1]
    if (prev && range.from <= prev.to) {
      if (range.to > prev.to) prev.to = range.to
    } else {
      merged.push({ ...range })
    }
  }
  return merged
}

function countWords(text: string): number {
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0
  const nonCjk = text
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, ' ')
    .match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0
  return cjk + nonCjk
}

const EXTERNAL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

export function parseMarkdownNote(content: string): NoteSnapshot {
  const { data: frontmatter, raw: frontmatterRaw, body } = parseFrontmatter(content)
  const bodyStart = content.length - body.length
  const lineStarts = buildLineStarts(content)
  const bodyStartLine = lineAtOffset(lineStarts, bodyStart)
  const lineEnding = detectLineEnding(content)

  const codeRanges: TextRange[] = []
  const headings: HeadingNode[] = []

  // Parse body only so frontmatter --- lines are never misread as Setext headings.
  parser.parse(body).iterate({
    enter(node) {
      const from = bodyStart + node.from
      const to = bodyStart + node.to
      if (IGNORED_NODE_TYPES.has(node.name)) {
        codeRanges.push({ from, to })
        return false
      }
      const level = HEADING_NODE_LEVELS[node.name]
      if (level !== undefined) {
        const rawText = content.slice(from, to)
        const cleanText = node.name.startsWith('ATX')
          ? rawText.replace(/^#{1,6}[ \t]+/, '').replace(/[ \t]+#+[ \t]*$/, '').trim()
          : rawText.split(/\r?\n/)[0].trim()
        headings.push({
          level,
          text: cleanText,
          line: lineAtOffset(lineStarts, from),
          from,
          to,
          sectionEnd: content.length,
        })
      }
    },
  })

  // Compute section end for each heading (up to next heading of same or higher level).
  for (let i = 0; i < headings.length; i++) {
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j].level <= headings[i].level) {
        headings[i].sectionEnd = headings[j].from
        break
      }
    }
  }

  const obsidianComments = computeObsidianCommentRanges(content, bodyStart, codeRanges)
  const ignored = mergeRanges(codeRanges, obsidianComments)

  // 1. Wikilinks and embeds: [[target#subpath|alias]] or ![[target]]
  const wikilinks: ParsedWikiLink[] = []
  const wikiRe = /(!?)\[\[([^\[\]\r\n|#]+?)(#[^\[\]\r\n|]*)?(?:\\?\|([^\[\]\r\n]*))?\]\]/g
  wikiRe.lastIndex = bodyStart
  for (const match of content.matchAll(wikiRe)) {
    const start = match.index
    if (start < bodyStart) continue
    const end = start + match[0].length
    const bracketStart = start + match[1].length
    if (isInsideRanges(ignored, start, end) || isEscaped(content, bracketStart)) continue
    const rawTarget = match[2]
    const target = rawTarget.trim()
    if (!target) continue
    const targetFrom = bracketStart + 2 + rawTarget.indexOf(target)
    const snippetStart = content.lastIndexOf('\n', targetFrom) + 1
    const snippetEnd = content.indexOf('\n', targetFrom + target.length)
    const snippet = content.slice(snippetStart, snippetEnd < 0 ? content.length : snippetEnd).trim()
    wikilinks.push({
      target,
      raw: match[0],
      embed: match[1] === '!',
      subpath: match[3] || undefined,
      alias: match[4] !== undefined ? match[4] : undefined,
      from: start,
      to: end,
      targetFrom,
      targetTo: targetFrom + target.length,
      line: lineAtOffset(lineStarts, start),
      snippet,
    })
  }

  // 2. Standard Markdown links and embeds: [text](path.md#sec) or ![alt](<path with space.md>)
  const markdownLinks: ParsedMarkdownLink[] = []
  const mdLinkRe = /(!?)\[([^\]]*)\]\((<[^>\r\n]+>|[^)\s\r\n]+)(?:[ \t]+(?:"[^"]*"|'[^']*'))?\)/g
  mdLinkRe.lastIndex = bodyStart
  for (const match of content.matchAll(mdLinkRe)) {
    const start = match.index
    if (start < bodyStart) continue
    const end = start + match[0].length
    if (isInsideRanges(ignored, start, end) || isEscaped(content, start)) continue
    // Skip if preceded by '[' (that would be a wikilink edge case)
    if (start > 0 && content[start - 1] === '[') continue
    const rawDest = match[3]
    const unwrapped = rawDest.startsWith('<') && rawDest.endsWith('>') ? rawDest.slice(1, -1) : rawDest
    if (!unwrapped || unwrapped.startsWith('#') || EXTERNAL_SCHEME_RE.test(unwrapped)) continue
    const hashIdx = unwrapped.indexOf('#')
    const rawPath = hashIdx >= 0 ? unwrapped.slice(0, hashIdx) : unwrapped
    const subpath = hashIdx >= 0 ? unwrapped.slice(hashIdx) : undefined
    let decoded = rawPath
    try {
      decoded = decodeURIComponent(rawPath)
    } catch {
      // keep raw if malformed percent-encoding
    }
    if (!decoded) continue
    const destOffsetInMatch = match[0].indexOf('(') + 1 + (rawDest.startsWith('<') ? 1 : 0)
    const targetFrom = start + destOffsetInMatch
    markdownLinks.push({
      target: decoded,
      rawTarget: rawPath,
      text: match[2],
      embed: match[1] === '!',
      subpath,
      from: start,
      to: end,
      targetFrom,
      targetTo: targetFrom + rawPath.length,
      line: lineAtOffset(lineStarts, start),
    })
  }

  // 3. Tags (frontmatter + body inline tags, strictly outside code/comments/frontmatter)
  const tagSet = new Set<string>()
  for (const rawTag of extractFrontmatterStringList(frontmatter, ['tags', 'tag'])) {
    const cleaned = rawTag.replace(/^#/, '')
    if (cleaned) tagSet.add(cleaned)
  }
  const inlineTagRe = /(^|[\s([{\u3000])#([\p{L}\p{N}_/-]+)/gu
  inlineTagRe.lastIndex = bodyStart
  for (const match of content.matchAll(inlineTagRe)) {
    const hashIndex = match.index + match[1].length
    if (hashIndex < bodyStart) continue
    const tag = match[2]
    if (!tag || /^\d+$/.test(tag)) continue
    if (isInsideRanges(ignored, hashIndex, hashIndex + 1 + tag.length)) continue
    tagSet.add(tag)
  }

  // 4. Aliases from frontmatter
  const aliases = extractFrontmatterStringList(frontmatter, ['aliases', 'alias'])

  // 5. Tasks (- [ ] / * [x] / + [/] / 1. [?]) outside code/comments
  const tasks: ParsedTask[] = []
  const taskRe = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[([^\r\n\]])\][ \t]+(.*)$/gm
  taskRe.lastIndex = bodyStart
  let headingCursor = 0
  for (const match of content.matchAll(taskRe)) {
    const start = match.index
    if (start < bodyStart) continue
    const end = start + match[0].length
    if (isInsideRanges(ignored, start, end)) continue
    while (headingCursor + 1 < headings.length && headings[headingCursor + 1].from <= start) {
      headingCursor++
    }
    const activeHeading = headings[headingCursor] && headings[headingCursor].from <= start && start < headings[headingCursor].sectionEnd
      ? headings[headingCursor].text
      : undefined
    const status = match[1]
    tasks.push({
      line: lineAtOffset(lineStarts, start),
      status,
      completed: status !== ' ',
      text: match[2].replace(/\r$/, ''),
      from: start,
      to: end,
      heading: activeHeading,
    })
  }

  const lines = content.length === 0 ? 0 : lineStarts.length
  const hasCrlf = content.includes('\r\n')
  const hasBareLf = hasCrlf && /(?:^|[^\r])\n/.test(content)
  const previewLineNo = headings[0]?.line ?? 1
  const previewStart = lineStarts[previewLineNo - 1] ?? 0
  const previewEnd = content.indexOf('\n', previewStart)
  const previewLine = content.slice(previewStart, previewEnd < 0 ? content.length : previewEnd).replace(/\r$/, '')
  const wordCount: WordCountStats = {
    words: countWords(body),
    characters: body.length,
    lines,
  }

  return {
    frontmatter,
    frontmatterRaw,
    bodyStart,
    bodyStartLine,
    lineEnding,
    hasMixedLineEndings: hasCrlf && hasBareLf,
    previewLine,
    previewLineNo,
    headings,
    wikilinks,
    markdownLinks,
    tags: [...tagSet],
    aliases,
    tasks,
    wordCount,
  }
}
