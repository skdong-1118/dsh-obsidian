import path from 'node:path'
import { watch, type FSWatcher } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { parseMarkdownNote, type NoteSnapshot, type ParsedTask } from '../parser/markdown.js'
import { createLinkResolver, noteTitleFromPath, sameNotePath, stripMd, type LinkResolver } from '../wikilink.js'
import { normalizeVaultPath } from '../vault-path.js'
import { isIgnoredVaultEntry, type VaultPolicy } from '../storage/policy.js'
import { hasFileExtension, pathKey } from '../storage/path-guard.js'
import type { Backlink, NoteRef, TagRef } from '../access.js'

export interface IndexedFile {
  path: string
  abs: string
  ext: string
  mtimeMs: number
  size: number
  /** Compact parsed AST summary for Markdown notes (raw content is NOT retained in RAM). */
  snapshot?: NoteSnapshot
}

export interface OutgoingLinkInfo {
  target: string
  resolved: string | null
  line: number
  kind: 'wiki' | 'markdown'
  embed: boolean
}

export interface UnresolvedLinkInfo {
  target: string
  count: number
  sources: string[]
}

export interface PropertySummary {
  name: string
  count: number
  types: string[]
}

export interface AliasInfo {
  alias: string
  path: string
}

export interface TaskItem extends ParsedTask {
  path: string
}

export interface TaskQueryFilter {
  dir?: string
  path?: string
  todo?: boolean
  done?: boolean
  status?: string
  query?: string
  heading?: string
  limit?: number
}

export interface VaultIndexStats {
  initialized: boolean
  watcherActive: boolean
  watchedDirs: number
  totalFiles: number
  markdownNotes: number
  tags: number
  unresolvedLinks: number
  orphans: number
  lastScanMs: number
}

interface GraphCache {
  resolver: LinkResolver
  backlinksByTarget: Map<string, Backlink[]>
  outgoingBySource: Map<string, OutgoingLinkInfo[]>
  unresolved: UnresolvedLinkInfo[]
  orphans: string[]
  deadends: string[]
}

const READ_CONCURRENCY = 32

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>, signal?: AbortSignal): Promise<void> {
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      signal?.throwIfAborted()
      const current = items[cursor++]
      await fn(current)
    }
  })
  await Promise.all(workers)
}

function classifyValueType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'list'
  if (typeof value === 'boolean') return 'checkbox'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return 'date'
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value)) return 'datetime'
    return 'text'
  }
  return typeof value
}

export class VaultIndex {
  private readonly files = new Map<string, IndexedFile>()
  private readonly keyToPath = new Map<string, string>()
  private initialized = false
  private buildPromise: Promise<void> | null = null
  private graphCache: GraphCache | null = null
  private readonly dirWatchers = new Map<string, FSWatcher>()
  private watcherEnabled = false
  private watcherActive = false
  private readonly dirtyPaths = new Set<string>()
  private fullRescanNeeded = false
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private lastScanMs = 0

  constructor(
    readonly vaultRoot: string,
    readonly policy: VaultPolicy,
  ) {}

  /**
   * Attaches precision per-directory fs.watch handlers only on non-excluded directories.
   * Avoids exhausting Linux inotify watches on .git/objects, .obsidian/plugins, or .trash.
   */
  startWatching(): boolean {
    if (this.watcherEnabled) return this.watcherActive
    this.watcherEnabled = true
    const ok = this.watchDirectory(this.vaultRoot)
    if (ok) {
      this.watcherActive = true
      void this.attachSubdirWatchers(this.vaultRoot)
    } else {
      this.watcherActive = false
    }
    return this.watcherActive
  }

  private watchDirectory(absDir: string): boolean {
    if (this.dirWatchers.has(absDir)) return true
    try {
      const watcher = watch(absDir, { persistent: false }, (eventType, filename) => {
        if (!filename) {
          this.fullRescanNeeded = true
          this.invalidateGraph()
          return
        }
        const entryName = String(filename)
        if (isIgnoredVaultEntry(entryName, this.policy)) return
        // On macOS/BSD kqueue, directory changes can fire with the directory's own basename.
        if (eventType === 'change' && entryName === path.basename(absDir)) {
          this.fullRescanNeeded = true
          this.invalidateGraph()
          return
        }
        const full = path.join(absDir, entryName)
        const rel = normalizeVaultPath(path.relative(this.vaultRoot, full))
        if (!rel || rel.startsWith('..')) return
        this.dirtyPaths.add(rel)
        this.invalidateGraph()
        this.scheduleFlush()
      })
      watcher.on('error', () => {
        this.unwatchDirectory(absDir)
        this.fullRescanNeeded = true
      })
      this.dirWatchers.set(absDir, watcher)
      return true
    } catch {
      return false
    }
  }

  private unwatchDirectory(absDir: string): void {
    const existing = this.dirWatchers.get(absDir)
    if (existing) {
      existing.close()
      this.dirWatchers.delete(absDir)
    }
  }

  private async attachSubdirWatchers(absDir: string): Promise<void> {
    if (!this.watcherEnabled) return
    this.watchDirectory(absDir)
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!this.watcherEnabled) return
      if (!entry.isDirectory() || isIgnoredVaultEntry(entry.name, this.policy)) continue
      await this.attachSubdirWatchers(path.join(absDir, entry.name))
    }
  }

  close(): void {
    this.watcherEnabled = false
    this.watcherActive = false
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    for (const watcher of this.dirWatchers.values()) watcher.close()
    this.dirWatchers.clear()
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flushDirty().catch(() => {
        this.fullRescanNeeded = true
      })
    }, 50)
    this.flushTimer.unref?.()
  }

  private invalidateGraph(): void {
    this.graphCache = null
  }

  async notifyChanged(rel: string): Promise<void> {
    const normalized = normalizeVaultPath(rel)
    if (!this.initialized) return
    await this.refreshSingle(normalized)
    if (this.watcherEnabled) {
      const parentDir = path.dirname(path.resolve(this.vaultRoot, normalized))
      if (!this.dirWatchers.has(parentDir)) {
        await this.attachSubdirWatchers(this.vaultRoot)
      }
    }
    this.invalidateGraph()
  }

  notifyDeleted(rel: string): void {
    const normalized = normalizeVaultPath(rel)
    this.removeEntry(normalized)
    this.invalidateGraph()
  }

  async ensureFresh(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (!this.initialized) {
      if (!this.buildPromise) {
        this.buildPromise = this.fullScan(signal).finally(() => {
          this.buildPromise = null
        })
      }
      await this.buildPromise
      signal?.throwIfAborted()
      return
    }

    if (this.watcherActive && !this.fullRescanNeeded) {
      await this.flushDirty(signal)
      if (!this.fullRescanNeeded) return
    }

    await this.fullScan(signal)
  }

  private async flushDirty(signal?: AbortSignal): Promise<void> {
    if (this.dirtyPaths.size === 0) return
    const batch = [...this.dirtyPaths]
    this.dirtyPaths.clear()
    await mapLimit(batch, READ_CONCURRENCY, async (rel) => {
      await this.refreshSingle(rel, signal)
    }, signal)
    this.invalidateGraph()
  }

  private async refreshSingle(rel: string, signal?: AbortSignal): Promise<void> {
    const abs = path.resolve(this.vaultRoot, rel)
    let info
    try {
      info = await stat(abs)
    } catch {
      this.removeEntry(rel)
      // If a watched directory disappeared, clean up its watcher and any nested entries.
      if (this.dirWatchers.has(abs)) {
        this.unwatchDirectory(abs)
        this.fullRescanNeeded = true
      }
      return
    }
    if (!info.isFile()) {
      if (info.isDirectory()) {
        if (this.watcherEnabled) await this.attachSubdirWatchers(abs)
        this.fullRescanNeeded = true
      } else {
        this.removeEntry(rel)
      }
      return
    }
    const existing = this.files.get(rel)
    if (existing && existing.mtimeMs === info.mtimeMs && existing.size === info.size) {
      return
    }
    const entry = await this.buildEntry(rel, abs, info.mtimeMs, info.size, signal)
    this.setEntry(entry)
  }

  private setEntry(entry: IndexedFile): void {
    this.files.set(entry.path, entry)
    this.keyToPath.set(pathKey(entry.path, this.policy.caseInsensitive), entry.path)
  }

  private removeEntry(rel: string): void {
    const existing = this.files.get(rel)
    if (existing) {
      this.files.delete(rel)
      this.keyToPath.delete(pathKey(rel, this.policy.caseInsensitive))
      return
    }
    const mapped = this.keyToPath.get(pathKey(rel, this.policy.caseInsensitive))
    if (mapped) {
      this.files.delete(mapped)
      this.keyToPath.delete(pathKey(mapped, this.policy.caseInsensitive))
    }
  }

  private async buildEntry(rel: string, abs: string, mtimeMs: number, size: number, signal?: AbortSignal): Promise<IndexedFile> {
    const ext = path.extname(rel).replace(/^\./, '')
    const isMd = hasFileExtension(rel, 'md', this.policy.caseInsensitive)
    if (!isMd) {
      return { path: rel, abs, ext, mtimeMs, size }
    }
    const content = await readFile(abs, { encoding: 'utf8', signal })
    const snapshot = parseMarkdownNote(content)
    return { path: rel, abs, ext, mtimeMs, size, snapshot }
  }

  private async fullScan(signal?: AbortSignal): Promise<void> {
    const start = performance.now()
    const discovered = new Map<string, { abs: string; mtimeMs: number; size: number }>()
    const activeDirs = new Set<string>()

    const visit = async (dir: string): Promise<void> => {
      signal?.throwIfAborted()
      activeDirs.add(dir)
      if (this.watcherEnabled) this.watchDirectory(dir)
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        signal?.throwIfAborted()
        return
      }
      signal?.throwIfAborted()
      const subdirs: string[] = []
      const fileEntries: Array<{ rel: string; abs: string }> = []
      for (const entry of entries) {
        if (isIgnoredVaultEntry(entry.name, this.policy)) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) subdirs.push(full)
        else if (entry.isFile()) {
          fileEntries.push({
            rel: normalizeVaultPath(path.relative(this.vaultRoot, full)),
            abs: full,
          })
        }
      }
      await mapLimit(fileEntries, READ_CONCURRENCY, async ({ rel, abs }) => {
        const info = await stat(abs).catch(() => null)
        if (info?.isFile()) discovered.set(rel, { abs, mtimeMs: info.mtimeMs, size: info.size })
      }, signal)
      for (const sub of subdirs) await visit(sub)
    }

    await visit(this.vaultRoot)
    signal?.throwIfAborted()

    // Close watchers on directories that no longer exist
    if (this.watcherEnabled) {
      for (const watched of [...this.dirWatchers.keys()]) {
        if (!activeDirs.has(watched)) this.unwatchDirectory(watched)
      }
    }

    let changed = false
    for (const existingPath of [...this.files.keys()]) {
      if (!discovered.has(existingPath)) {
        this.removeEntry(existingPath)
        changed = true
      }
    }

    const toParse: Array<{ rel: string; abs: string; mtimeMs: number; size: number }> = []
    for (const [rel, meta] of discovered) {
      const prev = this.files.get(rel)
      if (!prev || prev.mtimeMs !== meta.mtimeMs || prev.size !== meta.size) {
        toParse.push({ rel, ...meta })
      }
    }

    if (toParse.length > 0) {
      await mapLimit(toParse, READ_CONCURRENCY, async ({ rel, abs, mtimeMs, size }) => {
        const entry = await this.buildEntry(rel, abs, mtimeMs, size, signal)
        this.setEntry(entry)
      }, signal)
      changed = true
    }

    this.initialized = true
    this.fullRescanNeeded = false
    this.dirtyPaths.clear()
    this.lastScanMs = Math.round(performance.now() - start)
    if (changed || !this.graphCache) this.invalidateGraph()
  }

  getStats(): VaultIndexStats {
    const mdFiles = this.getMarkdownFiles()
    const graph = this.initialized ? this.ensureGraph() : null
    return {
      initialized: this.initialized,
      watcherActive: this.watcherActive,
      watchedDirs: this.dirWatchers.size,
      totalFiles: this.files.size,
      markdownNotes: mdFiles.length,
      tags: this.initialized ? this.getTags().length : 0,
      unresolvedLinks: graph ? graph.unresolved.length : 0,
      orphans: graph ? graph.orphans.length : 0,
      lastScanMs: this.lastScanMs,
    }
  }

  getAllFiles(): IndexedFile[] {
    return [...this.files.values()]
  }

  getMarkdownFiles(dir?: string): IndexedFile[] {
    const prefix = dir ? normalizeVaultPath(dir).replace(/\/+$/, '') + '/' : ''
    const prefixKey = pathKey(prefix, this.policy.caseInsensitive)
    const out: IndexedFile[] = []
    for (const file of this.files.values()) {
      if (!file.snapshot) continue
      if (prefix) {
        const fk = pathKey(file.path, this.policy.caseInsensitive)
        if (!fk.startsWith(prefixKey)) continue
      }
      out.push(file)
    }
    return out
  }

  getFile(rel: string): IndexedFile | undefined {
    const normalized = normalizeVaultPath(rel)
    const direct = this.files.get(normalized)
    if (direct) return direct
    const mapped = this.keyToPath.get(pathKey(normalized, this.policy.caseInsensitive))
    return mapped ? this.files.get(mapped) : undefined
  }

  listFiles(dir?: string, limit = 200, ext = 'md'): NoteRef[] {
    const prefix = dir ? normalizeVaultPath(dir).replace(/\/+$/, '') + '/' : ''
    const prefixKey = pathKey(prefix, this.policy.caseInsensitive)
    const matched: IndexedFile[] = []
    for (const file of this.files.values()) {
      if (prefix && !pathKey(file.path, this.policy.caseInsensitive).startsWith(prefixKey)) continue
      if (ext && !hasFileExtension(file.path, ext, this.policy.caseInsensitive)) continue
      matched.push(file)
    }
    matched.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    return matched.slice(0, limit).map((f) => ({
      path: f.path,
      title: noteTitleFromPath(f.path),
    }))
  }

  /**
   * Returns only Markdown files whose parsed wikilinks or Markdown links could
   * possibly reference `fromPath`, avoiding full-vault re-reads during move().
   */
  getCandidateLinkFiles(fromPath: string): IndexedFile[] {
    const normalizedFrom = normalizeVaultPath(fromPath)
    const baseName = path.posix.basename(normalizedFrom).toLowerCase()
    const baseStem = noteTitleFromPath(normalizedFrom).toLowerCase()
    const out: IndexedFile[] = []
    for (const file of this.getMarkdownFiles()) {
      const snap = file.snapshot!
      const wikiHit = snap.wikilinks.some((l) => {
        const lower = normalizeVaultPath(l.target).toLowerCase()
        const tail = lower.split('/').pop() ?? lower
        return tail === baseStem || tail === baseName
      })
      if (wikiHit) {
        out.push(file)
        continue
      }
      const mdHit = snap.markdownLinks.some((l) => {
        const lower = normalizeVaultPath(l.target).toLowerCase()
        const tail = lower.split('/').pop() ?? lower
        return tail === baseName || tail === baseStem
      })
      if (mdHit) out.push(file)
    }
    return out
  }

  private ensureGraph(): GraphCache {
    if (this.graphCache) return this.graphCache
    const mdFiles = this.getMarkdownFiles()
    mdFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    const notePaths = mdFiles.map((f) => f.path)
    const resolver = createLinkResolver(notePaths, this.policy.caseInsensitive)

    const backlinksByTarget = new Map<string, Backlink[]>()
    const outgoingBySource = new Map<string, OutgoingLinkInfo[]>()
    const unresolvedMap = new Map<string, { target: string; count: number; sources: Set<string> }>()
    const incomingCounts = new Map<string, number>()

    const targetKey = (stripped: string) => pathKey(stripped, this.policy.caseInsensitive)

    for (const file of mdFiles) {
      const snapshot = file.snapshot!
      const outgoing: OutgoingLinkInfo[] = []
      const seenTargetsInFile = new Set<string>()
      const sourceDir = path.posix.dirname(file.path)

      for (const link of snapshot.wikilinks) {
        const resolvedStripped = resolver(link.target)
        const resolvedFull = resolvedStripped ? (this.getFile(resolvedStripped + '.md')?.path ?? resolvedStripped + '.md') : null
        outgoing.push({
          target: link.target,
          resolved: resolvedFull,
          line: link.line,
          kind: 'wiki',
          embed: link.embed,
        })
        if (resolvedStripped) {
          const tk = targetKey(resolvedStripped)
          incomingCounts.set(tk, (incomingCounts.get(tk) ?? 0) + 1)
          if (!seenTargetsInFile.has(tk)) {
            seenTargetsInFile.add(tk)
            const list = backlinksByTarget.get(tk) ?? []
            list.push({
              path: file.path,
              title: noteTitleFromPath(file.path),
              snippet: link.snippet,
            })
            backlinksByTarget.set(tk, list)
          }
        } else {
          const assetCandidate = this.getFile(link.target)
          if (!assetCandidate) {
            const uk = targetKey(link.target)
            const rec = unresolvedMap.get(uk) ?? { target: link.target, count: 0, sources: new Set<string>() }
            rec.count++
            rec.sources.add(file.path)
            unresolvedMap.set(uk, rec)
          }
        }
      }

      for (const link of snapshot.markdownLinks) {
        const normTarget = normalizeVaultPath(link.target)
        const resolvedRel = normTarget.startsWith('/')
          ? normTarget.slice(1)
          : path.posix.normalize(sourceDir === '.' ? normTarget : path.posix.join(sourceDir, normTarget))
        const targetFile = this.getFile(resolvedRel) ?? this.getFile(resolvedRel + '.md')
        outgoing.push({
          target: link.target,
          resolved: targetFile?.path ?? null,
          line: link.line,
          kind: 'markdown',
          embed: link.embed,
        })
        if (targetFile && targetFile.snapshot) {
          const tk = targetKey(stripMd(targetFile.path))
          incomingCounts.set(tk, (incomingCounts.get(tk) ?? 0) + 1)
        }
      }

      outgoingBySource.set(pathKey(file.path, this.policy.caseInsensitive), outgoing)
    }

    const orphans: string[] = []
    const deadends: string[] = []
    for (const file of mdFiles) {
      const tk = targetKey(stripMd(file.path))
      if ((incomingCounts.get(tk) ?? 0) === 0) orphans.push(file.path)
      const outgoing = outgoingBySource.get(pathKey(file.path, this.policy.caseInsensitive)) ?? []
      if (!outgoing.some((l) => l.resolved !== null)) deadends.push(file.path)
    }

    const unresolved: UnresolvedLinkInfo[] = [...unresolvedMap.values()]
      .map((item) => ({
        target: item.target,
        count: item.count,
        sources: [...item.sources].sort(),
      }))
      .sort((a, b) => b.count - a.count || a.target.localeCompare(b.target))

    this.graphCache = {
      resolver,
      backlinksByTarget,
      outgoingBySource,
      unresolved,
      orphans,
      deadends,
    }
    return this.graphCache
  }

  getLinkResolver(): LinkResolver {
    return this.ensureGraph().resolver
  }

  getBacklinks(noteRel: string): Backlink[] {
    const graph = this.ensureGraph()
    const key = pathKey(stripMd(noteRel), this.policy.caseInsensitive)
    return [...(graph.backlinksByTarget.get(key) ?? [])]
  }

  getOutgoingLinks(noteRel: string): OutgoingLinkInfo[] {
    const graph = this.ensureGraph()
    const key = pathKey(noteRel, this.policy.caseInsensitive)
    return [...(graph.outgoingBySource.get(key) ?? [])]
  }

  getUnresolvedLinks(): UnresolvedLinkInfo[] {
    return this.ensureGraph().unresolved
  }

  getOrphans(): string[] {
    return this.ensureGraph().orphans
  }

  getDeadends(): string[] {
    return this.ensureGraph().deadends
  }

  getTags(dir?: string): TagRef[] {
    const counts = new Map<string, number>()
    for (const file of this.getMarkdownFiles(dir)) {
      for (const tag of file.snapshot!.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1)
      }
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag: `#${tag}`, count }))
      .sort((a, b) => a.tag.localeCompare(b.tag))
  }

  getProperties(dir?: string): PropertySummary[] {
    const stats = new Map<string, { count: number; types: Set<string> }>()
    for (const file of this.getMarkdownFiles(dir)) {
      const fm = file.snapshot!.frontmatter
      if (!fm || typeof fm !== 'object' || Array.isArray(fm)) continue
      for (const [key, value] of Object.entries(fm)) {
        const entry = stats.get(key) ?? { count: 0, types: new Set<string>() }
        entry.count++
        entry.types.add(classifyValueType(value))
        stats.set(key, entry)
      }
    }
    return [...stats.entries()]
      .map(([name, info]) => ({ name, count: info.count, types: [...info.types].sort() }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  }

  getAliases(dir?: string): AliasInfo[] {
    const out: AliasInfo[] = []
    for (const file of this.getMarkdownFiles(dir)) {
      for (const alias of file.snapshot!.aliases) {
        out.push({ alias, path: file.path })
      }
    }
    out.sort((a, b) => a.alias.localeCompare(b.alias) || a.path.localeCompare(b.path))
    return out
  }

  getTasks(filter: TaskQueryFilter = {}): TaskItem[] {
    const limit = filter.limit ?? 200
    const queryLower = filter.query?.toLowerCase()
    const headingLower = filter.heading?.toLowerCase()
    let files: IndexedFile[]
    if (filter.path) {
      const found = this.getFile(filter.path)
      files = found && found.snapshot ? [found] : []
    } else {
      files = this.getMarkdownFiles(filter.dir)
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    }

    const out: TaskItem[] = []
    for (const file of files) {
      for (const task of file.snapshot!.tasks) {
        if (filter.todo && task.completed) continue
        if (filter.done && !task.completed) continue
        if (filter.status !== undefined && task.status !== filter.status) continue
        if (headingLower && task.heading?.toLowerCase() !== headingLower) continue
        if (queryLower && !task.text.toLowerCase().includes(queryLower)) continue
        out.push({ ...task, path: file.path })
        if (out.length >= limit) return out
      }
    }
    return out
  }

  samePath(a: string, b: string): boolean {
    return sameNotePath(a, b, this.policy.caseInsensitive)
  }
}
