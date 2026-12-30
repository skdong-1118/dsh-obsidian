import { parseMarkdownNote } from './parser/markdown.js'

export function extractTags(content: string): Set<string> {
  return new Set(parseMarkdownNote(content).tags)
}
