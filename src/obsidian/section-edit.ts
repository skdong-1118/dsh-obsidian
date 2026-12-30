import type { HeadingNode, NoteSnapshot } from '../parser/markdown.js'

export type ReadMode = 'full' | 'outline' | 'frontmatter' | 'section' | 'range'

export interface ReadSliceOptions {
  mode?: ReadMode
  heading?: string
  startLine?: number
  endLine?: number
}

export interface SectionEditOptions {
  heading?: string
  position: 'append' | 'prepend' | 'replace'
  content: string
  createHeading?: boolean
  headingLevel?: number
  inline?: boolean
}

export interface PatchOperation {
  find: string
  replace: string
  replaceAll?: boolean
}

function normalizeHeadingQuery(query: string): string {
  return query.replace(/^#{1,6}\s+/, '').trim().toLowerCase()
}

export function findHeading(headings: readonly HeadingNode[], query: string): HeadingNode | undefined {
  const normalized = normalizeHeadingQuery(query)
  const exact = headings.find((h) => h.text.trim().toLowerCase() === normalized)
  if (exact) return exact
  // Allow hierarchical path syntax like "Parent > Child" or "Parent/Child"
  const parts = query.split(/\s*(?:>|\/)\s*/).map(normalizeHeadingQuery).filter(Boolean)
  if (parts.length <= 1) return undefined
  const stack: HeadingNode[] = []
  for (const h of headings) {
    while (stack.length > 0 && stack[stack.length - 1].level >= h.level) stack.pop()
    stack.push(h)
    const chain = stack.map((n) => n.text.trim().toLowerCase())
    if (chain.length >= parts.length && parts.every((p, idx) => chain[chain.length - parts.length + idx] === p)) {
      return h
    }
  }
  return undefined
}

export function sliceNoteContent(content: string, snapshot: NoteSnapshot, opts: ReadSliceOptions = {}): string {
  const mode: ReadMode = opts.mode ?? (opts.heading ? 'section' : (opts.startLine !== undefined || opts.endLine !== undefined ? 'range' : 'full'))
  if (mode === 'full') return content
  if (mode === 'frontmatter') return snapshot.frontmatterRaw ?? ''
  if (mode === 'outline') {
    if (snapshot.headings.length === 0) return ''
    return snapshot.headings.map((h) => `${'#'.repeat(h.level)} ${h.text} (L${h.line})`).join('\n')
  }
  if (mode === 'section') {
    if (!opts.heading) throw new Error('heading is required when mode is "section"')
    const target = findHeading(snapshot.headings, opts.heading)
    if (!target) throw new Error(`Heading not found: ${opts.heading}`)
    return content.slice(target.from, target.sectionEnd).replace(/[\r\n]+$/, '')
  }
  if (mode === 'range') {
    const lines = content.split(/\r?\n/)
    const start = Math.max(1, opts.startLine ?? 1)
    const end = Math.min(lines.length, opts.endLine ?? lines.length)
    if (start > end) return ''
    return lines.slice(start - 1, end).join('\n')
  }
  return content
}

export function editNoteSection(content: string, snapshot: NoteSnapshot, opts: SectionEditOptions): string {
  const eol = snapshot.lineEnding
  const insertText = opts.content

  if (!opts.heading) {
    if (opts.position === 'replace') return insertText
    if (opts.position === 'prepend') {
      const head = content.slice(0, snapshot.bodyStart)
      const body = content.slice(snapshot.bodyStart)
      const sep = opts.inline ? '' : (body.length > 0 && !insertText.endsWith('\n') ? eol : '')
      return head + insertText + sep + body
    }
    // append to end of note
    const sep = opts.inline ? '' : (content.length > 0 && !content.endsWith('\n') ? eol : '')
    return content + sep + insertText
  }

  const heading = findHeading(snapshot.headings, opts.heading)
  if (!heading) {
    if (!opts.createHeading) throw new Error(`Heading not found: ${opts.heading}`)
    const level = Math.min(6, Math.max(1, opts.headingLevel ?? 2))
    const headingLine = `${'#'.repeat(level)} ${opts.heading.replace(/^#{1,6}\s+/, '').trim()}`
    const sep = content.length > 0 ? (content.endsWith('\n\n') || content.endsWith('\r\n\r\n') ? '' : content.endsWith('\n') ? eol : eol + eol) : ''
    return `${content}${sep}${headingLine}${eol}${insertText}${insertText.endsWith('\n') ? '' : eol}`
  }

  // Locate the end of the heading line itself (skip trailing \r\n or \n)
  let headingLineEnd = heading.to
  if (content.startsWith('\r\n', headingLineEnd)) headingLineEnd += 2
  else if (content.startsWith('\n', headingLineEnd)) headingLineEnd += 1

  const beforeHeading = content.slice(0, heading.from)
  const headingHeader = content.slice(heading.from, headingLineEnd)
  const sectionBody = content.slice(headingLineEnd, heading.sectionEnd)
  const afterSection = content.slice(heading.sectionEnd)

  if (opts.position === 'replace') {
    const normalizedBody = insertText.length === 0 ? '' : (insertText.endsWith('\n') ? insertText : insertText + eol)
    const ensureHeaderNewline = headingHeader.endsWith('\n') ? headingHeader : headingHeader + eol
    const spacingBeforeNext = afterSection.length > 0 && normalizedBody.length > 0 && !normalizedBody.endsWith('\n\n') && !normalizedBody.endsWith('\r\n\r\n')
      ? eol
      : ''
    return beforeHeading + ensureHeaderNewline + normalizedBody + spacingBeforeNext + afterSection
  }

  if (opts.position === 'prepend') {
    const ensureHeaderNewline = headingHeader.endsWith('\n') ? headingHeader : headingHeader + eol
    const sep = opts.inline ? '' : (sectionBody.length > 0 && !insertText.endsWith('\n') ? eol : '')
    return beforeHeading + ensureHeaderNewline + insertText + sep + sectionBody + afterSection
  }

  // position === 'append' within the heading section (keep trailing blank lines before next heading tidy)
  const trailingMatch = /(?:\r?\n)+$/.exec(sectionBody)
  const trailingNewlines = trailingMatch ? trailingMatch[0] : ''
  const trimmedBody = trailingMatch ? sectionBody.slice(0, trailingMatch.index) : sectionBody
  const ensureHeaderNewline = headingHeader.endsWith('\n') ? headingHeader : headingHeader + eol
  const prefixSep = opts.inline ? '' : (trimmedBody.length > 0 ? eol : '')
  const suffixNewlines = afterSection.length > 0
    ? (trailingNewlines.length >= eol.length ? trailingNewlines : eol + eol)
    : (trailingNewlines || (insertText.endsWith('\n') ? '' : eol))
  return beforeHeading + ensureHeaderNewline + trimmedBody + prefixSep + insertText + suffixNewlines + afterSection
}

export function patchNoteContent(content: string, edits: readonly PatchOperation[]): { content: string; applied: number } {
  if (edits.length === 0) throw new Error('Expected at least one patch edit')
  let next = content
  let applied = 0
  for (const edit of edits) {
    if (!edit.find) throw new Error('Patch "find" string must be non-empty')
    // Match flexibly on LF vs CRLF if exact match misses
    let needle = edit.find
    let replacement = edit.replace
    if (!next.includes(needle) && next.includes('\r\n') && !needle.includes('\r\n')) {
      const crlfNeedle = needle.replace(/\n/g, '\r\n')
      if (next.includes(crlfNeedle)) {
        needle = crlfNeedle
        replacement = replacement.replace(/\r?\n/g, '\r\n')
      }
    }
    const first = next.indexOf(needle)
    if (first === -1) {
      throw new Error(`Patch target not found: ${JSON.stringify(edit.find.slice(0, 80))}`)
    }
    if (edit.replaceAll) {
      const parts = next.split(needle)
      applied += parts.length - 1
      next = parts.join(replacement)
    } else {
      const second = next.indexOf(needle, first + needle.length)
      if (second !== -1) {
        throw new Error(`Patch target matched multiple locations (set replaceAll: true or include more surrounding context): ${JSON.stringify(edit.find.slice(0, 80))}`)
      }
      next = next.slice(0, first) + replacement + next.slice(first + needle.length)
      applied += 1
    }
  }
  return { content: next, applied }
}
