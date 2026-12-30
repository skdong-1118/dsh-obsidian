import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { renameAcrossDevices } from '../rename.js'
import { guardPath, normalizeVaultPath } from '../vault-path.js'
import { createVaultPolicy, isIgnoredVaultEntry, type VaultPolicy, type VaultPolicyInput } from './policy.js'
import { assertNoCaseCollision, assertRealpathInsideVault, pathKey, validatePortablePath } from './path-guard.js'

export class ConflictError extends Error {
  constructor(
    public readonly filePath: string,
    public readonly expectedEtag: string,
    public readonly actualEtag: string,
  ) {
    super(`File "${filePath}" changed on disk (expected etag ${expectedEtag}, actual ${actualEtag}). Re-read before retrying.`)
    this.name = 'ConflictError'
  }
}

export interface StoredFile {
  path: string
  abs: string
  content: string
  etag: string
  lineEnding: '\n' | '\r\n'
  mtimeMs: number
  size: number
  binary?: boolean
  mimeType?: string
}

const BINARY_EXTENSIONS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.exe': 'application/octet-stream',
  '.dll': 'application/octet-stream',
  '.so': 'application/octet-stream',
  '.dylib': 'application/octet-stream',
  '.sqlite': 'application/x-sqlite3',
  '.db': 'application/x-sqlite3',
  '.wasm': 'application/wasm',
}

export function detectBinaryFile(filePath: string, buf: Buffer): { binary: boolean; mimeType?: string } {
  const ext = path.extname(filePath).toLowerCase()
  const knownMime = BINARY_EXTENSIONS[ext]
  if (knownMime) return { binary: true, mimeType: knownMime }
  const sampleLen = Math.min(buf.length, 8192)
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return { binary: true, mimeType: 'application/octet-stream' }
  }
  return { binary: false }
}

export interface WriteOptions {
  expectedEtag?: string
  preserveLineEnding?: boolean
  validateContent?: (abs: string, content: string) => void
}

export interface TrashEntry {
  trashPath: string
  originalPath: string
  size: number
  mtimeMs: number
}

export function computeEtag(content: string | Buffer): string {
  return 'v1:' + createHash('sha256').update(content).digest('hex').slice(0, 16)
}

export function detectLineEnding(content: string): '\n' | '\r\n' {
  const crlf = content.indexOf('\r\n')
  if (crlf === -1) return '\n'
  const lf = content.indexOf('\n')
  return lf === crlf + 1 ? '\r\n' : '\n'
}

export function applyLineEnding(content: string, ending: '\n' | '\r\n'): string {
  const lf = content.replace(/\r\n/g, '\n')
  return ending === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf
}

export class VaultStore {
  readonly vaultRoot: string
  readonly policy: VaultPolicy
  private readonly locks = new Map<string, Promise<unknown>>()
  private deleteCounter = 0

  constructor(vaultRoot: string, policyInput: VaultPolicyInput = {}) {
    this.vaultRoot = path.resolve(vaultRoot)
    this.policy = createVaultPolicy(policyInput)
  }

  async resolveReadPath(rel: string): Promise<{ abs: string; canonical: string }> {
    const abs = guardPath(this.vaultRoot, rel)
    await assertRealpathInsideVault(this.vaultRoot, abs)
    const canonical = normalizeVaultPath(path.relative(this.vaultRoot, abs))
    return { abs, canonical }
  }

  async resolveWritePath(rel: string, options: { allowSamePath?: string } = {}): Promise<{ abs: string; canonical: string }> {
    const abs = guardPath(this.vaultRoot, rel)
    const canonical = normalizeVaultPath(path.relative(this.vaultRoot, abs))
    if (this.policy.portableFilenames) validatePortablePath(canonical)
    await assertRealpathInsideVault(this.vaultRoot, abs)
    if (this.policy.caseInsensitive) {
      await assertNoCaseCollision(this.vaultRoot, canonical, options)
    }
    return { abs, canonical }
  }

  withFileLock<T>(abs: string, action: () => Promise<T>): Promise<T> {
    const key = pathKey(abs, this.policy.caseInsensitive)
    const previous = this.locks.get(key) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(action)
    this.locks.set(key, current)
    return current.finally(() => {
      if (this.locks.get(key) === current) this.locks.delete(key)
    })
  }

  async exists(abs: string): Promise<boolean> {
    try {
      await stat(abs)
      return true
    } catch {
      return false
    }
  }

  async readText(rel: string, signal?: AbortSignal): Promise<StoredFile> {
    const { abs, canonical } = await this.resolveReadPath(rel)
    const [buf, info] = await Promise.all([
      readFile(abs, { signal }),
      stat(abs),
    ])
    const bin = detectBinaryFile(canonical, buf)
    if (bin.binary) {
      return {
        path: canonical,
        abs,
        content: `[Binary file: ${canonical} (${info.size} bytes, ${bin.mimeType}). Raw bytes omitted to protect context.]`,
        etag: computeEtag(buf),
        lineEnding: '\n',
        mtimeMs: info.mtimeMs,
        size: info.size,
        binary: true,
        mimeType: bin.mimeType,
      }
    }
    const content = buf.toString('utf8')
    return {
      path: canonical,
      abs,
      content,
      etag: computeEtag(content),
      lineEnding: detectLineEnding(content),
      mtimeMs: info.mtimeMs,
      size: info.size,
    }
  }

  writeText(
    rel: string,
    content: string,
    opts: WriteOptions = {},
  ): Promise<{ path: string; created: boolean; etag: string }> {
    const abs = guardPath(this.vaultRoot, rel)
    return this.withFileLock(abs, async () => {
      const { canonical } = await this.resolveWritePath(rel)
      opts.validateContent?.(abs, content)
      const existingInfo = await stat(abs).catch(() => null)
      let nextContent = content
      if (existingInfo) {
        const current = await readFile(abs, 'utf8')
        if (opts.expectedEtag !== undefined) {
          const actualEtag = computeEtag(current)
          if (actualEtag !== opts.expectedEtag) {
            throw new ConflictError(canonical, opts.expectedEtag, actualEtag)
          }
        }
        nextContent = this.formatLineEndings(content, detectLineEnding(current), opts.preserveLineEnding ?? false)
      } else {
        if (opts.expectedEtag !== undefined) {
          throw new ConflictError(canonical, opts.expectedEtag, 'missing')
        }
        if (this.policy.lineEnding === 'crlf') nextContent = applyLineEnding(content, '\r\n')
        else if (this.policy.lineEnding === 'lf') nextContent = applyLineEnding(content, '\n')
      }

      await this.commitWrite(abs, nextContent, existingInfo?.mode)
      return { path: canonical, created: existingInfo === null, etag: computeEtag(nextContent) }
    })
  }

  mutateText<R>(
    rel: string,
    mutator: (file: StoredFile) => { content: string; result: R } | Promise<{ content: string; result: R }>,
    opts: { expectedEtag?: string; preserveLineEnding?: boolean; validateContent?: (abs: string, content: string) => void } = {},
  ): Promise<{ path: string; etag: string; result: R }> {
    const abs = guardPath(this.vaultRoot, rel)
    return this.withFileLock(abs, async () => {
      const { canonical } = await this.resolveWritePath(rel)
      const [current, info] = await Promise.all([readFile(abs, 'utf8'), stat(abs)])
      const currentEtag = computeEtag(current)
      if (opts.expectedEtag !== undefined && currentEtag !== opts.expectedEtag) {
        throw new ConflictError(canonical, opts.expectedEtag, currentEtag)
      }
      const lineEnding = detectLineEnding(current)
      const { content: rawNext, result } = await mutator({
        path: canonical,
        abs,
        content: current,
        etag: currentEtag,
        lineEnding,
        mtimeMs: info.mtimeMs,
        size: info.size,
      })
      const nextContent = this.formatLineEndings(rawNext, lineEnding, opts.preserveLineEnding ?? true)
      opts.validateContent?.(abs, nextContent)
      await this.commitWrite(abs, nextContent, info.mode)
      return { path: canonical, etag: computeEtag(nextContent), result }
    })
  }

  async moveFile(fromRel: string, toRel: string): Promise<{ from: string; to: string }> {
    const { abs: fromAbs, canonical: canonicalFrom } = await this.resolveReadPath(fromRel)
    const { abs: toAbs, canonical: canonicalTo } = await this.resolveWritePath(toRel, { allowSamePath: canonicalFrom })
    if (await this.exists(toAbs) && (await realpath(fromAbs)) !== (await realpath(toAbs))) {
      throw new Error(`Move destination already exists: ${canonicalTo}`)
    }
    await mkdir(path.dirname(toAbs), { recursive: true })
    await renameAcrossDevices(fromAbs, toAbs)
    return { from: canonicalFrom, to: canonicalTo }
  }

  async trashFile(rel: string): Promise<{ path: string; trashedTo: string }> {
    const { abs, canonical } = await this.resolveReadPath(rel)
    const trashDir = path.join(this.vaultRoot, '.trash')
    await mkdir(trashDir, { recursive: true })
    let target = path.join(trashDir, canonical)
    if (await this.exists(target)) {
      const ext = path.extname(canonical)
      const stem = ext ? canonical.slice(0, -ext.length) : canonical
      target = path.join(trashDir, `${stem}.${Date.now()}.${++this.deleteCounter}${ext}`)
    }
    await mkdir(path.dirname(target), { recursive: true })
    await renameAcrossDevices(abs, target)
    return { path: canonical, trashedTo: normalizeVaultPath(path.relative(this.vaultRoot, target)) }
  }

  async listTrash(): Promise<TrashEntry[]> {
    const trashDir = path.join(this.vaultRoot, '.trash')
    const out: TrashEntry[] = []
    const visit = async (dir: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          await visit(full)
        } else if (entry.isFile()) {
          const info = await stat(full).catch(() => null)
          if (!info) continue
          const trashRel = normalizeVaultPath(path.relative(this.vaultRoot, full))
          const originalRel = trashRel.replace(/^\.trash\//, '')
          out.push({
            trashPath: trashRel,
            originalPath: originalRel,
            size: info.size,
            mtimeMs: info.mtimeMs,
          })
        }
      }
    }
    await visit(trashDir)
    out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.trashPath.localeCompare(b.trashPath))
    return out
  }

  async restoreTrash(trashRel: string, destinationRel?: string): Promise<{ from: string; restoredTo: string }> {
    const normalizedTrash = normalizeVaultPath(trashRel)
    const canonicalTrash = normalizedTrash.startsWith('.trash/') ? normalizedTrash : `.trash/${normalizedTrash}`
    const { abs: srcAbs, canonical: verifiedSrc } = await this.resolveReadPath(canonicalTrash)
    if (!verifiedSrc.startsWith('.trash/')) {
      throw new Error(`Expected a path inside .trash/: ${trashRel}`)
    }
    const defaultDest = verifiedSrc.slice('.trash/'.length)
    const { abs: destAbs, canonical: verifiedDest } = await this.resolveWritePath(destinationRel ?? defaultDest)
    if (await this.exists(destAbs)) {
      throw new Error(`Restore destination already exists: ${verifiedDest}`)
    }
    await mkdir(path.dirname(destAbs), { recursive: true })
    await renameAcrossDevices(srcAbs, destAbs)
    return { from: verifiedSrc, restoredTo: verifiedDest }
  }

  async walkFiles(dir?: string, ext?: string, signal?: AbortSignal): Promise<string[]> {
    const base = dir ? (await this.resolveReadPath(dir)).abs : this.vaultRoot
    const files: string[] = []
    const visit = async (directory: string): Promise<void> => {
      signal?.throwIfAborted()
      let entries
      try {
        entries = await readdir(directory, { withFileTypes: true })
      } catch {
        signal?.throwIfAborted()
        return
      }
      signal?.throwIfAborted()
      for (const entry of entries) {
        if (isIgnoredVaultEntry(entry.name, this.policy)) continue
        const full = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          await visit(full)
        } else if (entry.isFile()) {
          if (!ext) {
            files.push(full)
          } else {
            const match = this.policy.caseInsensitive
              ? entry.name.toLowerCase().endsWith('.' + ext.toLowerCase())
              : entry.name.endsWith('.' + ext)
            if (match) files.push(full)
          }
        }
      }
    }
    await visit(base)
    return files
  }

  private formatLineEndings(content: string, original: '\n' | '\r\n', preserve: boolean): string {
    if (this.policy.lineEnding === 'lf') return applyLineEnding(content, '\n')
    if (this.policy.lineEnding === 'crlf') return applyLineEnding(content, '\r\n')
    return preserve ? applyLineEnding(content, original) : content
  }

  private async commitWrite(abs: string, content: string, existingMode?: number): Promise<void> {
    await mkdir(path.dirname(abs), { recursive: true })
    if (this.policy.writeMode === 'in-place') {
      await writeFile(abs, content, 'utf8')
      return
    }
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${randomUUID()}.tmp`)
    await writeFile(tmp, content, 'utf8')
    try {
      if (this.policy.preservePermissions && existingMode !== undefined && process.platform !== 'win32') {
        await chmod(tmp, existingMode & 0o777).catch(() => {})
      }
      await rename(tmp, abs)
    } finally {
      await rm(tmp, { force: true })
    }
  }
}
