import type { VaultAccess } from '../access.js'

export interface VaultEntry {
  name: string
  vaultRoot: string
  access: VaultAccess
  clientVaultName?: string
  isDefault: boolean
}

export interface VaultSummary {
  name: string
  path: string
  isDefault: boolean
  clientVaultName?: string
}

export class VaultRegistry {
  private readonly entries: VaultEntry[]
  private readonly byName = new Map<string, VaultEntry>()
  readonly primary: VaultEntry

  constructor(entries: readonly VaultEntry[]) {
    if (entries.length === 0) throw new Error('VaultRegistry requires at least one vault')
    this.entries = [...entries]
    const defaultEntry = this.entries.find((e) => e.isDefault) ?? this.entries[0]
    this.primary = defaultEntry
    for (const entry of this.entries) {
      const key = entry.name.trim().toLowerCase()
      if (!key) throw new Error('Vault name must be non-empty')
      if (this.byName.has(key)) throw new Error(`Duplicate vault name: ${entry.name}`)
      this.byName.set(key, entry)
    }
  }

  get size(): number {
    return this.entries.length
  }

  get isMultiVault(): boolean {
    return this.entries.length > 1
  }

  get vaultRoots(): string[] {
    return this.entries.map((e) => e.vaultRoot)
  }

  get names(): string[] {
    return this.entries.map((e) => e.name)
  }

  resolve(vaultName?: string): VaultEntry {
    if (!vaultName || vaultName.trim() === '') return this.primary
    const found = this.byName.get(vaultName.trim().toLowerCase())
    if (!found) {
      throw new Error(`Unknown vault "${vaultName}". Available vaults: ${this.names.join(', ')}`)
    }
    return found
  }

  list(): VaultSummary[] {
    return this.entries.map((e) => ({
      name: e.name,
      path: e.vaultRoot,
      isDefault: e.isDefault,
      ...(e.clientVaultName ? { clientVaultName: e.clientVaultName } : {}),
    }))
  }

  dispose(): void {
    for (const entry of this.entries) {
      entry.access.dispose?.()
    }
  }
}
