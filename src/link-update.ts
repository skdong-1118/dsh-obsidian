import path from 'node:path'
import { noteTitleFromPath, sameNotePath, stripMd, wikiTargets, type LinkResolver } from './wikilink.js'
import { normalizeVaultPath } from './vault-path.js'
import { parseMarkdownNote } from './parser/markdown.js'

export interface LinkRewriteResult {
  content: string
  changed: boolean
}

export interface LinkRewriteOptions {
  caseInsensitive?: boolean
  sourceFilePath?: string
  newLinkFormat?: 'shortest' | 'relative' | 'absolute'
  rewriteMarkdownLinks?: boolean
}

function encodeMarkdownPath(relPath: string, preserveEncoding: boolean): string {
  if (!preserveEncoding) return relPath
  return relPath.split('/').map(seg => encodeURIComponent(seg)).join('/')
}

function resolveMarkdownLinkTarget(sourceFilePath: string, rawTarget: string): string {
  const normalized = normalizeVaultPath(rawTarget)
  if (normalized.startsWith('/')) return normalized.slice(1)
  const sourceDir = path.posix.dirname(normalizeVaultPath(sourceFilePath))
  return path.posix.normalize(sourceDir === '.' ? normalized : path.posix.join(sourceDir, normalized))
}

export function rewriteNoteLinks(
  content: string,
  from: string,
  to: string,
  resolveLink: LinkResolver,
  destinationResolver?: LinkResolver,
  options: LinkRewriteOptions = {},
): LinkRewriteResult {
  const caseInsensitive = options.caseInsensitive ?? (process.platform === 'win32')
  const normalizedFrom = normalizeVaultPath(from)
  const normalizedTo = normalizeVaultPath(to)
  const isMdTarget = /\.md$/i.test(normalizedFrom)
  const fromBase = isMdTarget ? noteTitleFromPath(normalizedFrom) : path.posix.basename(normalizedFrom)
  const toBase = isMdTarget ? noteTitleFromPath(normalizedTo) : path.posix.basename(normalizedTo)
  const fromPath = isMdTarget ? stripMd(normalizedFrom) : normalizedFrom
  const toPath = isMdTarget ? stripMd(normalizedTo) : normalizedTo

  const replacements: Array<{ start: number; end: number; text: string }> = []

  // 1. Wikilinks & embeds ([[target]] / ![[target]])
  for (const { target, from: start, to: end } of wikiTargets(content)) {
    const resolved = resolveLink(target)
    if (!resolved || !sameNotePath(resolved, fromPath, caseInsensitive)) continue

    let replacement: string
    const prefersShort = options.newLinkFormat !== 'absolute' &&
      sameNotePath(isMdTarget ? stripMd(target) : normalizeVaultPath(target), fromBase, caseInsensitive) &&
      (!destinationResolver || destinationResolver(toBase) === toPath)
    if (prefersShort) {
      replacement = toBase
    } else if (options.newLinkFormat === 'relative' && options.sourceFilePath) {
      const sourceDir = path.posix.dirname(normalizeVaultPath(options.sourceFilePath))
      const rel = path.posix.relative(sourceDir === '.' ? '' : sourceDir, toPath)
      replacement = rel
    } else {
      replacement = toPath
    }
    if (isMdTarget && /\.md$/i.test(target) && /\.md$/i.test(normalizedTo)) replacement += normalizedTo.slice(-3)
    if (replacement === target) continue
    replacements.push({ start, end, text: replacement })
  }

  // 2. Standard Markdown links ([label](path.md) / ![alt](path))
  if (options.rewriteMarkdownLinks && options.sourceFilePath) {
    const snapshot = parseMarkdownNote(content)
    const sourceDir = path.posix.dirname(normalizeVaultPath(options.sourceFilePath))
    for (const link of snapshot.markdownLinks) {
      const resolvedPath = resolveMarkdownLinkTarget(options.sourceFilePath, link.target)
      const matchesTarget =
        sameNotePath(resolvedPath, normalizedFrom, caseInsensitive) ||
        sameNotePath(stripMd(resolvedPath), fromPath, caseInsensitive)
      if (!matchesTarget) continue

      const hadMdExt = /\.md$/i.test(link.target)
      const targetWithExt = hadMdExt || !/\.md$/i.test(normalizedTo) ? normalizedTo : stripMd(normalizedTo)
      const wasRelative = link.target.startsWith('./') || link.target.startsWith('../') || !link.target.startsWith('/')
      let nextTarget: string
      if (link.target.startsWith('/')) {
        nextTarget = '/' + targetWithExt
      } else if (wasRelative && sourceDir !== '.') {
        const rel = path.posix.relative(sourceDir, targetWithExt)
        nextTarget = rel.startsWith('.') ? rel : (link.target.startsWith('./') ? './' + rel : rel)
      } else {
        nextTarget = link.target.startsWith('./') ? './' + targetWithExt : targetWithExt
      }
      const wasPercentEncoded = /%[0-9a-f]{2}/i.test(link.rawTarget) || /\s/.test(nextTarget)
      const encoded = encodeMarkdownPath(nextTarget, wasPercentEncoded && !link.rawTarget.includes(' '))
      if (encoded === link.rawTarget) continue
      replacements.push({ start: link.targetFrom, end: link.targetTo, text: encoded })
    }
  }

  if (replacements.length === 0) return { content, changed: false }
  replacements.sort((a, b) => a.start - b.start)
  const parts: string[] = []
  let last = 0
  for (const r of replacements) {
    if (r.start < last) continue
    parts.push(content.slice(last, r.start), r.text)
    last = r.end
  }
  parts.push(content.slice(last))
  return { content: parts.join(''), changed: true }
}
