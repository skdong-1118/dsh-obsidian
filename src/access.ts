import type { Workflow, WorkflowArgs } from './cli-workflows.js'
import type { JsonValue } from './json-value.js'
import type { CanvasMutationOp } from './vault-document.js'
import type { AliasInfo, OutgoingLinkInfo, PropertySummary, TaskItem, TaskQueryFilter, UnresolvedLinkInfo } from './index/vault-index.js'
import type { PatchOperation, ReadSliceOptions, SectionEditOptions } from './obsidian/section-edit.js'
import type { TaskUpdateSpec } from './obsidian/tasks.js'
import type { TrashEntry } from './storage/fs-store.js'
import type { TemplateRef } from './obsidian/templates.js'
import type { WordCountStats } from './parser/markdown.js'
import type { GitHistoryOptions, GitHistoryResult } from './obsidian/git-history.js'
import type { VaultHealthReport } from './obsidian/health.js'

export const baseFormats = ['json', 'csv', 'tsv', 'md', 'paths'] as const
export interface BaseQueryTarget {
  path?: string
  file?: string
  format?: typeof baseFormats[number]
}

export interface NoteRef { path: string; title: string }

export interface SearchHit {
  path: string
  line: number
  lineText: string
  contextBefore: string[]
  contextAfter: string[]
}

export interface Backlink { path: string; title: string; snippet: string }

export interface ReadResult {
  path: string
  title: string
  frontmatter: JsonValue | null
  content: string
  etag?: string
  wordCount?: WordCountStats
  binary?: boolean
  size?: number
  mimeType?: string
}

export interface FrontmatterData {
  path: string
  data: JsonValue | null
  raw: string | null
  etag?: string
}

export interface TagRef { tag: string; count: number }

export interface WriteResult { path: string; created: boolean; etag?: string }
export interface AppendResult { path: string; etag?: string }
export interface MoveResult { from: string; to: string; linksUpdated: boolean; dryRun?: boolean; affectedFiles?: string[] }
export interface DeleteResult { path: string; trashedTo: string }
export interface PatchResult { path: string; applied: number; etag: string; dryRun?: boolean; preview?: string }
export interface SectionEditResult { path: string; etag: string }

export interface DailyNoteOptions {
  date?: string
  content?: string
  heading?: string
  createHeading?: boolean
  inline?: boolean
  createIfMissing?: boolean
}

export interface DailyNoteResult {
  path: string
  exists: boolean
  created?: boolean
  content?: string
  etag?: string
}

export interface TaskUpdateResponse {
  path: string
  line: number
  previousStatus: string
  nextStatus: string
  text: string
  etag: string
}

export type GraphQueryResult =
  | { kind: 'links'; path: string; links: OutgoingLinkInfo[] }
  | { kind: 'unresolved'; links: UnresolvedLinkInfo[] }
  | { kind: 'orphans'; paths: string[] }
  | { kind: 'deadends'; paths: string[] }

export type VaultMetadataResult =
  | { kind: 'properties'; properties: PropertySummary[] }
  | { kind: 'aliases'; aliases: AliasInfo[] }

export interface TemplateActionOptions {
  name?: string
  title?: string
  date?: string
  variables?: Record<string, string>
  outputPath?: string
  overwrite?: boolean
}

export type TemplateActionResult =
  | { action: 'list'; templates: TemplateRef[] }
  | { action: 'render'; templatePath: string; rendered: string }
  | { action: 'create'; templatePath: string; path: string; created: boolean; etag: string }

export type TrashActionResult =
  | { action: 'list'; entries: TrashEntry[] }
  | { action: 'restore'; from: string; restoredTo: string }

export interface SearchQueryOptions {
  dir?: string
  context?: number
  limit?: number
  tag?: string
  frontmatter?: Record<string, JsonValue>
}

export interface VaultAccess {
  readonly vaultRoot: string
  dispose?(): void
  list(dir?: string, limit?: number, ext?: string): Promise<NoteRef[]>
  search(query: string, opts?: SearchQueryOptions, signal?: AbortSignal): Promise<SearchHit[]>
  read(path: string, opts?: ReadSliceOptions): Promise<ReadResult>
  frontmatter(path: string): Promise<FrontmatterData>
  backlinks(path: string, signal?: AbortSignal): Promise<Backlink[]>
  workflow?(command: Workflow, args: WorkflowArgs, signal?: AbortSignal): Promise<string>
  queryBase?(target: string | BaseQueryTarget, view?: string, signal?: AbortSignal): Promise<JsonValue[] | string>
  addCanvasItem(path: string, kind: 'node' | 'edge', item: JsonValue): Promise<{ path: string; id: string }>
  editCanvas(path: string, id: string, changes: JsonValue): Promise<{ path: string; id: string }>
  mutateCanvas?(path: string, operations: readonly CanvasMutationOp[], expectedEtag?: string): Promise<{ path: string; ids: string[]; etag: string }>
  write(path: string, content: string, opts?: { expectedEtag?: string }): Promise<WriteResult>
  append(path: string, content: string): Promise<AppendResult>
  patch?(path: string, edits: readonly PatchOperation[], expectedEtag?: string, opts?: { dryRun?: boolean }): Promise<PatchResult>
  editSection?(path: string, opts: SectionEditOptions, expectedEtag?: string): Promise<SectionEditResult>
  move(from: string, to: string, signal?: AbortSignal, opts?: { dryRun?: boolean }): Promise<MoveResult>
  delete(path: string): Promise<DeleteResult>
  trash?(action: 'list' | 'restore', opts?: { trashPath?: string; destination?: string }): Promise<TrashActionResult>
  setProperty(path: string, key: string, value: JsonValue): Promise<FrontmatterData>
  deleteProperty(path: string, key: string): Promise<FrontmatterData>
  updateProperties?(path: string, set?: Record<string, JsonValue>, remove?: readonly string[], expectedEtag?: string): Promise<FrontmatterData>
  listTags(opts?: { dir?: string }, signal?: AbortSignal): Promise<TagRef[]>
  graph?(kind: 'links' | 'unresolved' | 'orphans' | 'deadends', notePath?: string, signal?: AbortSignal): Promise<GraphQueryResult>
  vaultMetadata?(kind: 'properties' | 'aliases', dir?: string, signal?: AbortSignal): Promise<VaultMetadataResult>
  daily?(action: 'path' | 'read' | 'append' | 'prepend', opts?: DailyNoteOptions): Promise<DailyNoteResult>
  queryTasks?(filter?: TaskQueryFilter & { daily?: boolean; date?: string }, signal?: AbortSignal): Promise<TaskItem[]>
  updateTask?(target: { path?: string; daily?: boolean; date?: string }, spec: TaskUpdateSpec, expectedEtag?: string): Promise<TaskUpdateResponse>
  templates?(action: 'list' | 'render' | 'create', opts?: TemplateActionOptions): Promise<TemplateActionResult>
  gitHistory?(action: 'status' | 'log' | 'diff' | 'show', opts?: GitHistoryOptions, signal?: AbortSignal): Promise<GitHistoryResult>
  health?(opts?: { audit?: boolean }, signal?: AbortSignal): Promise<VaultHealthReport>
}
