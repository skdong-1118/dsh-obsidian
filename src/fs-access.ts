import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  addCanvasItem,
  editCanvasDocument,
  mutateCanvasDocument,
  rewriteCanvasFileRefs,
  validateVaultDocument,
  type CanvasMutationOp,
} from './vault-document.js'
import {
  deleteFrontmatterProperty,
  parseFrontmatter,
  setFrontmatterProperty,
  updateFrontmatterProperties,
} from './frontmatter.js'
import { createLinkResolver, noteTitleFromPath, sameNotePath } from './wikilink.js'
import { rewriteNoteLinks } from './link-update.js'
import { searchVault, type SearchOptions } from './search.js'
import { guardPath, normalizeVaultPath } from './vault-path.js'
import { VaultStore } from './storage/fs-store.js'
import { type VaultPolicy, type VaultPolicyInput } from './storage/policy.js'
import { parseMarkdownNote } from './parser/markdown.js'
import { VaultIndex, type TaskItem, type TaskQueryFilter } from './index/vault-index.js'
import { readObsidianConfig } from './obsidian/config-reader.js'
import { editNoteSection, patchNoteContent, sliceNoteContent, type PatchOperation, type ReadSliceOptions, type SectionEditOptions } from './obsidian/section-edit.js'
import { expandObsidianTemplate, parseDateInput, resolveDailyNotePath } from './obsidian/daily.js'
import { listVaultTemplates, renderVaultTemplate, resolveTemplatePath } from './obsidian/templates.js'
import { updateTaskInContent, type TaskUpdateSpec } from './obsidian/tasks.js'
import { queryBaseDocument } from './obsidian/bases-engine.js'
import { queryGitHistory, type GitHistoryOptions, type GitHistoryResult } from './obsidian/git-history.js'
import { inspectVaultHealth, type VaultHealthReport } from './obsidian/health.js'
import type {
  AppendResult,
  Backlink,
  BaseQueryTarget,
  DailyNoteOptions,
  DailyNoteResult,
  DeleteResult,
  FrontmatterData,
  GraphQueryResult,
  MoveResult,
  NoteRef,
  PatchResult,
  ReadResult,
  SearchHit,
  SearchQueryOptions,
  SectionEditResult,
  TagRef,
  TaskUpdateResponse,
  TemplateActionOptions,
  TemplateActionResult,
  TrashActionResult,
  VaultAccess,
  VaultMetadataResult,
  WriteResult,
} from './access.js'
import type { JsonValue } from './json-value.js'

export interface FsAccessOptions {
  watch?: boolean
}

export class FsAccess implements VaultAccess {
  readonly vaultRoot: string
  readonly excludeDirs: string[]
  readonly store: VaultStore
  readonly index: VaultIndex

  constructor(
    vaultRoot: string,
    excludeDirsOrPolicy: readonly string[] | VaultPolicyInput = [],
    options: FsAccessOptions = {},
  ) {
    const policyInput: VaultPolicyInput = Array.isArray(excludeDirsOrPolicy)
      ? { excludeDirs: excludeDirsOrPolicy, ignoreSambaNoise: false }
      : (excludeDirsOrPolicy as VaultPolicyInput)
    this.store = new VaultStore(vaultRoot, policyInput)
    this.vaultRoot = this.store.vaultRoot
    this.excludeDirs = [...this.store.policy.excludeDirs]
    this.index = new VaultIndex(this.vaultRoot, this.store.policy)
    if (options.watch) this.index.startWatching()
  }

  get policy(): VaultPolicy {
    return this.store.policy
  }

  dispose(): void {
    this.index.close()
  }

  async list(dir?: string, limit = 200, ext = 'md'): Promise<NoteRef[]> {
    const baseDir = dir ? (await this.store.resolveReadPath(dir)).canonical : undefined
    await this.index.ensureFresh()
    return this.index.listFiles(baseDir, limit, ext)
  }

  async search(query: string, opts?: SearchOptions & SearchQueryOptions, signal?: AbortSignal): Promise<SearchHit[]> {
    const tagFilter = opts?.tag?.replace(/^#/, '').trim().toLowerCase()
    const fmFilter = opts?.frontmatter && Object.keys(opts.frontmatter).length > 0 ? opts.frontmatter : undefined
    const hasMetaFilter = Boolean(tagFilter || fmFilter)
    const trimmedQuery = query ?? ''

    if (!hasMetaFilter) {
      return searchVault(
        this.vaultRoot,
        this.excludeDirs,
        trimmedQuery,
        {
          ...opts,
          caseInsensitive: opts?.caseInsensitive ?? this.policy.caseInsensitive,
          ignoreSambaNoise: opts?.ignoreSambaNoise ?? this.policy.ignoreSambaNoise,
        },
        signal,
      )
    }

    const canonicalDir = opts?.dir ? (await this.store.resolveReadPath(opts.dir)).canonical : undefined
    await this.index.ensureFresh(signal)

    const matchesMetadata = (filePath: string): boolean => {
      const entry = this.index.getFile(filePath)
      if (!entry?.snapshot) return false
      if (tagFilter) {
        const hasTag = entry.snapshot.tags.some((t) => {
          const tl = t.toLowerCase()
          return tl === tagFilter || tl.startsWith(tagFilter + '/')
        })
        if (!hasTag) return false
      }
      if (fmFilter) {
        const fm = entry.snapshot.frontmatter
        if (!fm || typeof fm !== 'object' || Array.isArray(fm)) return false
        for (const [k, expected] of Object.entries(fmFilter)) {
          if (!Object.hasOwn(fm, k)) return false
          const actual = (fm as Record<string, unknown>)[k]
          if (typeof expected === 'string') {
            if (Array.isArray(actual)) {
              if (!actual.some((item) => String(item).toLowerCase() === expected.toLowerCase())) return false
            } else if (String(actual ?? '').toLowerCase() !== expected.toLowerCase()) {
              return false
            }
          } else if (Array.isArray(actual)) {
            if (!actual.some((item) => isDeepStrictEqual(item, expected))) return false
          } else if (!isDeepStrictEqual(actual, expected)) {
            return false
          }
        }
      }
      return true
    }

    const limit = opts?.limit ?? 50
    if (trimmedQuery === '') {
      const files = this.index.getMarkdownFiles(canonicalDir)
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      const hits: SearchHit[] = []
      for (const file of files) {
        if (!matchesMetadata(file.path)) continue
        const snap = file.snapshot!
        hits.push({
          path: file.path,
          line: snap.previewLineNo,
          lineText: snap.previewLine,
          contextBefore: [],
          contextAfter: [],
        })
        if (hits.length >= limit) break
      }
      return hits
    }

    // Fetch a generous pool of text hits before applying metadata intersection
    const rawHits = await searchVault(
      this.vaultRoot,
      this.excludeDirs,
      trimmedQuery,
      {
        ...opts,
        limit: Math.max(limit * 10, 500),
        caseInsensitive: opts?.caseInsensitive ?? this.policy.caseInsensitive,
        ignoreSambaNoise: opts?.ignoreSambaNoise ?? this.policy.ignoreSambaNoise,
      },
      signal,
    )
    return rawHits.filter((hit) => matchesMetadata(hit.path)).slice(0, limit)
  }

  async read(filePath: string, opts?: ReadSliceOptions): Promise<ReadResult> {
    const file = await this.store.readText(filePath)
    if (file.binary) {
      return {
        path: file.path,
        title: noteTitleFromPath(file.path),
        frontmatter: null,
        content: file.content,
        etag: file.etag,
        binary: true,
        size: file.size,
        mimeType: file.mimeType,
      }
    }
    const isMd = file.path.toLowerCase().endsWith('.md')
    if (isMd && opts && (opts.mode || opts.heading || opts.startLine !== undefined || opts.endLine !== undefined)) {
      const snapshot = parseMarkdownNote(file.content)
      return {
        path: file.path,
        title: noteTitleFromPath(file.path),
        frontmatter: snapshot.frontmatter,
        content: sliceNoteContent(file.content, snapshot, opts),
        etag: file.etag,
        wordCount: snapshot.wordCount,
      }
    }
    const { data } = parseFrontmatter(file.content)
    return {
      path: file.path,
      title: noteTitleFromPath(file.path),
      frontmatter: data,
      content: file.content,
      etag: file.etag,
    }
  }

  async frontmatter(filePath: string): Promise<FrontmatterData> {
    const file = await this.store.readText(filePath)
    const { data, raw } = parseFrontmatter(file.content)
    return { path: file.path, data, raw, etag: file.etag }
  }

  async backlinks(notePath: string, signal?: AbortSignal): Promise<Backlink[]> {
    const { canonical } = await this.store.resolveReadPath(notePath)
    await this.index.ensureFresh(signal)
    return this.index.getBacklinks(canonical)
  }

  async graph(
    kind: 'links' | 'unresolved' | 'orphans' | 'deadends',
    notePath?: string,
    signal?: AbortSignal,
  ): Promise<GraphQueryResult> {
    await this.index.ensureFresh(signal)
    if (kind === 'links') {
      if (!notePath) throw new Error('path is required for graph kind "links"')
      const { canonical } = await this.store.resolveReadPath(notePath)
      return { kind: 'links', path: canonical, links: this.index.getOutgoingLinks(canonical) }
    }
    if (kind === 'unresolved') return { kind: 'unresolved', links: this.index.getUnresolvedLinks() }
    if (kind === 'orphans') return { kind: 'orphans', paths: this.index.getOrphans() }
    return { kind: 'deadends', paths: this.index.getDeadends() }
  }

  async vaultMetadata(
    kind: 'properties' | 'aliases',
    dir?: string,
    signal?: AbortSignal,
  ): Promise<VaultMetadataResult> {
    const canonicalDir = dir ? (await this.store.resolveReadPath(dir)).canonical : undefined
    await this.index.ensureFresh(signal)
    if (kind === 'properties') return { kind: 'properties', properties: this.index.getProperties(canonicalDir) }
    return { kind: 'aliases', aliases: this.index.getAliases(canonicalDir) }
  }

  addCanvasItem(filePath: string, kind: 'node' | 'edge', item: JsonValue) {
    return this.updateCanvas(filePath, (content) => addCanvasItem(content, kind, item))
  }

  editCanvas(filePath: string, id: string, changes: JsonValue) {
    return this.updateCanvas(filePath, (content) => ({ id, content: editCanvasDocument(content, id, changes) }))
  }

  async mutateCanvas(
    filePath: string,
    operations: readonly CanvasMutationOp[],
    expectedEtag?: string,
  ): Promise<{ path: string; ids: string[]; etag: string }> {
    const abs = guardPath(this.vaultRoot, filePath)
    if (path.extname(abs).toLowerCase() !== '.canvas') throw new Error('Expected a .canvas file')
    const { path: savedPath, etag, result } = await this.store.mutateText(
      filePath,
      (file) => {
        const { content, ids } = mutateCanvasDocument(file.content, operations)
        return { content, result: ids }
      },
      { expectedEtag, preserveLineEnding: false },
    )
    await this.index.notifyChanged(savedPath)
    return { path: savedPath, ids: result, etag }
  }

  private async updateCanvas(filePath: string, change: (content: string) => { id: string; content: string }) {
    const abs = guardPath(this.vaultRoot, filePath)
    if (path.extname(abs).toLowerCase() !== '.canvas') throw new Error('Expected a .canvas file')
    const { path: savedPath, result } = await this.store.mutateText(
      filePath,
      (file) => {
        const { id, content } = change(file.content)
        return { content, result: id }
      },
      { preserveLineEnding: false },
    )
    await this.index.notifyChanged(savedPath)
    return { path: savedPath, id: result }
  }

  async write(filePath: string, content: string, opts?: { expectedEtag?: string }): Promise<WriteResult> {
    const result = await this.store.writeText(filePath, content, {
      expectedEtag: opts?.expectedEtag,
      preserveLineEnding: false,
      validateContent: validateVaultDocument,
    })
    await this.index.notifyChanged(result.path)
    return result
  }

  async append(filePath: string, content: string): Promise<AppendResult> {
    const { abs, canonical } = await this.store.resolveWritePath(filePath)
    const exists = await this.store.exists(abs)
    if (!exists) {
      const created = await this.store.writeText(canonical, content)
      await this.index.notifyChanged(created.path)
      return { path: created.path, etag: created.etag }
    }
    const mutated = await this.store.mutateText(
      canonical,
      (file) => {
        const sep = file.content && !file.content.endsWith('\n') ? file.lineEnding : ''
        return { content: file.content + sep + content, result: undefined }
      },
      { preserveLineEnding: true },
    )
    await this.index.notifyChanged(mutated.path)
    return { path: mutated.path, etag: mutated.etag }
  }

  async patch(
    filePath: string,
    edits: readonly PatchOperation[],
    expectedEtag?: string,
    opts?: { dryRun?: boolean },
  ): Promise<PatchResult> {
    if (opts?.dryRun) {
      const file = await this.store.readText(filePath)
      if (expectedEtag !== undefined && file.etag !== expectedEtag) {
        throw new Error(`File "${file.path}" changed on disk (expected etag ${expectedEtag}, actual ${file.etag}). Re-read before retrying.`)
      }
      const { content: next, applied } = patchNoteContent(file.content, edits)
      validateVaultDocument(file.abs, next)
      const preview = edits
        .map((e, i) => `--- edit #${i + 1}\n- ${e.find}\n+ ${e.replace}`)
        .join('\n')
      return { path: file.path, applied, etag: file.etag, dryRun: true, preview }
    }
    const mutated = await this.store.mutateText(
      filePath,
      (file) => {
        const { content, applied } = patchNoteContent(file.content, edits)
        return { content, result: applied }
      },
      { expectedEtag, preserveLineEnding: true, validateContent: validateVaultDocument },
    )
    await this.index.notifyChanged(mutated.path)
    return { path: mutated.path, applied: mutated.result, etag: mutated.etag }
  }

  async editSection(filePath: string, opts: SectionEditOptions, expectedEtag?: string): Promise<SectionEditResult> {
    const mutated = await this.store.mutateText(
      filePath,
      (file) => {
        const snapshot = parseMarkdownNote(file.content)
        const content = editNoteSection(file.content, snapshot, opts)
        return { content, result: undefined }
      },
      { expectedEtag, preserveLineEnding: true },
    )
    await this.index.notifyChanged(mutated.path)
    return { path: mutated.path, etag: mutated.etag }
  }

  async move(from: string, to: string, signal?: AbortSignal, opts?: { dryRun?: boolean }): Promise<MoveResult> {
    await this.index.ensureFresh(signal)
    const obsidianConfig = await readObsidianConfig(this.vaultRoot)
    const caseInsensitive = this.policy.caseInsensitive

    const { abs: fromAbs, canonical: canonicalFrom } = await this.store.resolveReadPath(from)
    const { abs: toAbs, canonical: canonicalTo } = await this.store.resolveWritePath(to, { allowSamePath: canonicalFrom })
    if (!(await this.store.exists(fromAbs))) {
      throw new Error(`Move source does not exist: ${canonicalFrom}`)
    }
    if (await this.store.exists(toAbs) && !sameNotePath(canonicalFrom, canonicalTo, caseInsensitive)) {
      throw new Error(`Move destination already exists: ${canonicalTo}`)
    }

    const isMdTarget = /\.md$/i.test(canonicalFrom)
    const poolPaths = isMdTarget
      ? this.index.getMarkdownFiles().map((f) => f.path)
      : this.index.getAllFiles().map((f) => f.path)
    const resolveLink = createLinkResolver(poolPaths, caseInsensitive)
    const destinationResolver = createLinkResolver(
      poolPaths.map((p) => (sameNotePath(p, canonicalFrom, caseInsensitive) ? canonicalTo : p)),
      caseInsensitive,
    )

    // Pre-filter via in-memory index to only Markdown notes that could reference canonicalFrom
    const candidateFiles = this.index.getCandidateLinkFiles(canonicalFrom)
    const canvasRefs = this.index.listFiles(undefined, 10_000, 'canvas')

    if (opts?.dryRun) {
      const affectedFiles: string[] = []
      for (const file of candidateFiles) {
        signal?.throwIfAborted()
        const stored = await this.store.readText(file.path, signal)
        const { changed } = rewriteNoteLinks(
          stored.content,
          canonicalFrom,
          canonicalTo,
          resolveLink,
          destinationResolver,
          {
            caseInsensitive,
            sourceFilePath: file.path,
            newLinkFormat: obsidianConfig.app.newLinkFormat,
            rewriteMarkdownLinks: true,
          },
        )
        if (changed) affectedFiles.push(file.path)
      }
      for (const canvasRef of canvasRefs) {
        signal?.throwIfAborted()
        const stored = await this.store.readText(canvasRef.path, signal)
        const { changed } = rewriteCanvasFileRefs(stored.content, canonicalFrom, canonicalTo, caseInsensitive)
        if (changed) affectedFiles.push(canvasRef.path)
      }
      return {
        from: canonicalFrom,
        to: canonicalTo,
        linksUpdated: affectedFiles.length > 0,
        dryRun: true,
        affectedFiles,
      }
    }

    const moved = await this.store.moveFile(canonicalFrom, canonicalTo)
    this.index.notifyDeleted(moved.from)
    await this.index.notifyChanged(moved.to)

    let linksUpdated = false

    for (const file of candidateFiles) {
      signal?.throwIfAborted()
      const targetFilePath = sameNotePath(file.path, moved.from, caseInsensitive) ? moved.to : file.path
      const stored = await this.store.readText(targetFilePath, signal)
      const { content: next, changed } = rewriteNoteLinks(
        stored.content,
        moved.from,
        moved.to,
        resolveLink,
        destinationResolver,
        {
          caseInsensitive,
          sourceFilePath: targetFilePath,
          newLinkFormat: obsidianConfig.app.newLinkFormat,
          rewriteMarkdownLinks: true,
        },
      )
      if (changed) {
        await this.store.writeText(targetFilePath, next, { preserveLineEnding: true })
        await this.index.notifyChanged(targetFilePath)
        linksUpdated = true
      }
    }

    for (const canvasRef of canvasRefs) {
      signal?.throwIfAborted()
      const stored = await this.store.readText(canvasRef.path, signal)
      const { content: next, changed } = rewriteCanvasFileRefs(stored.content, moved.from, moved.to, caseInsensitive)
      if (changed) {
        await this.store.writeText(canvasRef.path, next, { preserveLineEnding: false })
        await this.index.notifyChanged(canvasRef.path)
        linksUpdated = true
      }
    }

    return { from: moved.from, to: moved.to, linksUpdated }
  }

  async delete(filePath: string): Promise<DeleteResult> {
    const result = await this.store.trashFile(filePath)
    this.index.notifyDeleted(result.path)
    return result
  }

  async trash(
    action: 'list' | 'restore',
    opts: { trashPath?: string; destination?: string } = {},
  ): Promise<TrashActionResult> {
    if (action === 'list') {
      return { action: 'list', entries: await this.store.listTrash() }
    }
    if (!opts.trashPath) throw new Error('trashPath is required to restore a trashed file')
    const restored = await this.store.restoreTrash(opts.trashPath, opts.destination)
    await this.index.notifyChanged(restored.restoredTo)
    return { action: 'restore', ...restored }
  }

  async setProperty(filePath: string, key: string, value: JsonValue): Promise<FrontmatterData> {
    const mutated = await this.store.mutateText(
      filePath,
      (file) => ({ content: setFrontmatterProperty(file.content, key, value), result: undefined }),
      { preserveLineEnding: true },
    )
    await this.index.notifyChanged(mutated.path)
    return this.verifiedProperty(mutated.path, key, value)
  }

  async deleteProperty(filePath: string, key: string): Promise<FrontmatterData> {
    const mutated = await this.store.mutateText(
      filePath,
      (file) => ({ content: deleteFrontmatterProperty(file.content, key), result: undefined }),
      { preserveLineEnding: true },
    )
    await this.index.notifyChanged(mutated.path)
    return this.verifiedProperty(mutated.path, key)
  }

  async updateProperties(
    filePath: string,
    set: Record<string, JsonValue> = {},
    remove: readonly string[] = [],
    expectedEtag?: string,
  ): Promise<FrontmatterData> {
    const mutated = await this.store.mutateText(
      filePath,
      (file) => ({ content: updateFrontmatterProperties(file.content, set, remove), result: undefined }),
      { expectedEtag, preserveLineEnding: true },
    )
    await this.index.notifyChanged(mutated.path)
    const result = await this.frontmatter(mutated.path)
    if (result.data === null && result.raw !== null) throw new Error(`Invalid frontmatter in ${mutated.path}`)
    const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data : {}
    for (const [k, expected] of Object.entries(set)) {
      if (!Object.hasOwn(data, k) || !isDeepStrictEqual(data[k], expected)) {
        throw new Error(`Property ${k} in ${mutated.path} did not match the requested change on disk`)
      }
    }
    for (const k of remove) {
      if (Object.hasOwn(data, k)) {
        throw new Error(`Property ${k} in ${mutated.path} was not removed on disk`)
      }
    }
    return result
  }

  protected async verifiedProperty(filePath: string, key: string, expected?: JsonValue): Promise<FrontmatterData> {
    const result = await this.frontmatter(filePath)
    const data = result.data
    if (data === null && result.raw !== null) throw new Error(`Invalid frontmatter in ${filePath}`)
    const present = data !== null && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, key)
    if (expected === undefined ? !present : present && isDeepStrictEqual(data[key], expected)) return result
    throw new Error(`Property ${key} in ${filePath} did not match the requested change on disk`)
  }

  async listTags(opts?: { dir?: string }, signal?: AbortSignal): Promise<TagRef[]> {
    const canonicalDir = opts?.dir ? (await this.store.resolveReadPath(opts.dir)).canonical : undefined
    await this.index.ensureFresh(signal)
    return this.index.getTags(canonicalDir)
  }

  async daily(action: 'path' | 'read' | 'append' | 'prepend', opts: DailyNoteOptions = {}): Promise<DailyNoteResult> {
    const config = await readObsidianConfig(this.vaultRoot)
    const date = parseDateInput(opts.date)
    const notePath = resolveDailyNotePath(config.dailyNotes, date)
    const abs = guardPath(this.vaultRoot, notePath)
    const existed = await this.store.exists(abs)

    if (action === 'path') {
      return { path: notePath, exists: existed }
    }

    let created = false
    const ensureDailyExists = async (): Promise<void> => {
      if (await this.store.exists(abs)) return
      let initial = ''
      if (config.dailyNotes.template) {
        await this.index.ensureFresh()
        try {
          const tplPath = await resolveTemplatePath(this.index, config.templates, config.dailyNotes.template)
          const tplFile = await this.store.readText(tplPath)
          initial = expandObsidianTemplate(tplFile.content, {
            title: noteTitleFromPath(notePath),
            date,
            dateFormat: config.templates.dateFormat,
            timeFormat: config.templates.timeFormat,
          })
        } catch {
          // Template missing: create an empty daily note gracefully.
        }
      }
      await this.write(notePath, initial)
      created = true
    }

    if (action === 'read') {
      if (!existed && opts.createIfMissing) await ensureDailyExists()
      if (!(await this.store.exists(abs))) {
        return { path: notePath, exists: false }
      }
      const note = await this.read(notePath)
      return { path: note.path, exists: true, created, content: note.content, etag: note.etag }
    }

    if (opts.content === undefined) throw new Error(`content is required for daily action "${action}"`)
    await ensureDailyExists()
    const edited = await this.editSection(notePath, {
      heading: opts.heading,
      position: action,
      content: opts.content,
      createHeading: opts.createHeading,
      inline: opts.inline,
    })
    return { path: edited.path, exists: true, created, etag: edited.etag }
  }

  async queryTasks(
    filter: TaskQueryFilter & { daily?: boolean; date?: string } = {},
    signal?: AbortSignal,
  ): Promise<TaskItem[]> {
    await this.index.ensureFresh(signal)
    let targetPath = filter.path
    if (filter.daily) {
      const config = await readObsidianConfig(this.vaultRoot)
      targetPath = resolveDailyNotePath(config.dailyNotes, parseDateInput(filter.date))
    } else if (targetPath) {
      targetPath = (await this.store.resolveReadPath(targetPath)).canonical
    }
    const dir = filter.dir ? (await this.store.resolveReadPath(filter.dir)).canonical : undefined
    return this.index.getTasks({ ...filter, path: targetPath, dir })
  }

  async updateTask(
    target: { path?: string; daily?: boolean; date?: string },
    spec: TaskUpdateSpec,
    expectedEtag?: string,
  ): Promise<TaskUpdateResponse> {
    let notePath = target.path
    if (target.daily) {
      const config = await readObsidianConfig(this.vaultRoot)
      notePath = resolveDailyNotePath(config.dailyNotes, parseDateInput(target.date))
    }
    if (!notePath) throw new Error('Specify either path or daily: true')

    const mutated = await this.store.mutateText(
      notePath,
      (file) => {
        const updated = updateTaskInContent(file.content, spec)
        return { content: updated.content, result: updated }
      },
      { expectedEtag, preserveLineEnding: true },
    )
    await this.index.notifyChanged(mutated.path)
    return {
      path: mutated.path,
      line: spec.line,
      previousStatus: mutated.result.previousStatus,
      nextStatus: mutated.result.nextStatus,
      text: mutated.result.text,
      etag: mutated.etag,
    }
  }

  async templates(action: 'list' | 'render' | 'create', opts: TemplateActionOptions = {}): Promise<TemplateActionResult> {
    const config = await readObsidianConfig(this.vaultRoot)
    await this.index.ensureFresh()
    if (action === 'list') {
      return { action: 'list', templates: await listVaultTemplates(this.index, config.templates) }
    }
    if (!opts.name) throw new Error('Template name or path is required')
    const date = parseDateInput(opts.date)
    const { templatePath, rendered } = await renderVaultTemplate(
      this.store,
      this.index,
      config.templates,
      opts.name,
      {
        title: opts.title ?? (opts.outputPath ? noteTitleFromPath(opts.outputPath) : undefined),
        date,
        variables: opts.variables,
      },
    )
    if (action === 'render') {
      return { action: 'render', templatePath, rendered }
    }
    if (!opts.outputPath) throw new Error('outputPath is required when action is "create"')
    const { abs, canonical } = await this.store.resolveWritePath(opts.outputPath)
    if (!opts.overwrite && await this.store.exists(abs)) {
      throw new Error(`Destination already exists (set overwrite: true to replace): ${canonical}`)
    }
    const written = await this.write(canonical, rendered)
    return { action: 'create', templatePath, path: written.path, created: written.created, etag: written.etag! }
  }

  async queryBase(
    target: string | BaseQueryTarget,
    view?: string,
    signal?: AbortSignal,
  ): Promise<JsonValue[] | string> {
    const { path: basePath, file, format = 'json' } = typeof target === 'string' ? { path: target } : target
    if (basePath && file) throw new Error('Choose only one of: path, file')
    await this.index.ensureFresh(signal)

    let resolvedPath: string | undefined
    if (basePath) {
      const { canonical } = await this.store.resolveReadPath(basePath)
      if (path.extname(canonical).toLowerCase() !== '.base') throw new Error('Expected a .base file')
      resolvedPath = canonical
    } else if (file) {
      const withExt = file.toLowerCase().endsWith('.base') ? file : `${file}.base`
      const direct = this.index.getFile(withExt)
      if (direct) {
        resolvedPath = direct.path
      } else {
        const allBases = this.index.listFiles(undefined, 500, 'base')
        const matches = allBases.filter((b) => path.posix.basename(b.path).toLowerCase() === path.posix.basename(withExt).toLowerCase())
        if (matches.length === 1) resolvedPath = matches[0].path
        else if (matches.length > 1) throw new Error(`Ambiguous .base file name "${file}": supply an exact vault-relative path`)
        else throw new Error(`Base file not found: ${file}`)
      }
    } else {
      throw new Error('Specify a vault-relative .base path or file name')
    }

    const stored = await this.store.readText(resolvedPath, signal)
    return queryBaseDocument(stored.content, this.index, {
      view,
      format,
      baseFile: this.index.getFile(resolvedPath),
    })
  }

  gitHistory(
    action: 'status' | 'log' | 'diff' | 'show',
    opts?: GitHistoryOptions,
    signal?: AbortSignal,
  ): Promise<GitHistoryResult> {
    return queryGitHistory(this.vaultRoot, action, opts, signal)
  }

  health(opts?: { audit?: boolean }, signal?: AbortSignal): Promise<VaultHealthReport> {
    return inspectVaultHealth(this.vaultRoot, this.policy, this.index, opts, signal)
  }
}
