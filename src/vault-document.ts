import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { parse as parseYaml } from 'yaml'
import { foldCase } from './case-fold.js'
import { normalizeVaultPath } from './vault-path.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function entries(doc: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = doc[key]
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error(`Expected ${key} to be a list of objects`)
  return value
}

const canvasContentFields = new Map([['text', 'text'], ['file', 'file'], ['link', 'url']])

function validateCanvas(doc: Record<string, unknown>): void {
  const ids = new Set<string>()
  function registerId(id: unknown): string {
    if (typeof id !== 'string' || !id || ids.has(id)) throw new Error('Canvas IDs must be unique non-empty strings')
    ids.add(id)
    return id
  }
  const nodeIds = new Set<string>()
  for (const node of entries(doc, 'nodes')) {
    nodeIds.add(registerId(node.id))
    for (const field of ['x', 'y', 'width', 'height']) {
      if (!Number.isInteger(node[field])) throw new Error(`Canvas node ${node.id} needs an integer ${field}`)
    }
    if (node.type === 'group') continue
    const field = typeof node.type === 'string' && canvasContentFields.get(node.type)
    if (!field || typeof node[field] !== 'string') throw new Error(`Invalid Canvas node type or content on ${node.id}`)
  }
  for (const edge of entries(doc, 'edges')) {
    registerId(edge.id)
    for (const endpoint of [edge.fromNode, edge.toNode]) {
      if (typeof endpoint !== 'string' || !nodeIds.has(endpoint)) {
        throw new Error(`Canvas edge ${edge.id} references an unknown node: ${endpoint}`)
      }
    }
  }
}

const editableCanvasFields: Record<string, readonly string[]> = {
  text: ['text'], file: ['file', 'subpath'], link: ['url'], group: ['label', 'background', 'backgroundStyle'],
  edge: ['fromNode', 'toNode', 'fromSide', 'toSide', 'fromEnd', 'toEnd', 'label', 'color'],
}
const canvasEnums: Record<string, readonly string[]> = {
  fromSide: ['top', 'right', 'bottom', 'left'], toSide: ['top', 'right', 'bottom', 'left'],
  fromEnd: ['none', 'arrow'], toEnd: ['none', 'arrow'], backgroundStyle: ['cover', 'ratio', 'repeat'],
}
const geometry = ['x', 'y', 'width', 'height']

function setCanvasFields(item: Record<string, unknown>, fields: readonly string[], changes: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(changes)) {
    if (!fields.includes(key)) throw new Error(`Cannot edit ${key} on Canvas item ${item.id}`)
    if (geometry.includes(key) ? !Number.isInteger(value) : typeof value !== 'string') {
      throw new Error(`Invalid value for Canvas field ${key}`)
    }
    if (canvasEnums[key] && !canvasEnums[key].includes(String(value))) throw new Error(`Invalid Canvas ${key}`)
    if (key === 'subpath' && !String(value).startsWith('#')) throw new Error('Canvas subpath must start with #')
    if (key === 'color' && !/^(?:[1-6]|#[0-9a-f]{6})$/i.test(String(value))) throw new Error('Invalid Canvas color')
    item[key] = value
  }
}

export type CanvasMutationOp =
  | { op: 'add_node'; item: unknown }
  | { op: 'add_edge'; item: unknown }
  | { op: 'edit'; id: string; changes: unknown }
  | { op: 'remove'; id: string }

function applyAddItem(doc: Record<string, unknown>, kind: 'node' | 'edge', input: unknown): string {
  if (!isRecord(input)) throw new Error(`Expected a Canvas ${kind} object`)
  const { id = randomBytes(8).toString('hex'), ...fields } = input
  if (typeof id !== 'string' || !id) throw new Error('Expected a non-empty Canvas ID')
  const item: Record<string, unknown> = { id }
  if (kind === 'node') {
    const { type, ...changes } = fields
    if (typeof type !== 'string' || !['text', 'file', 'link', 'group'].includes(type)) throw new Error('Invalid Canvas node type')
    item.type = type
    setCanvasFields(item, [...geometry, 'color', ...editableCanvasFields[type]], changes)
    doc.nodes = [...entries(doc, 'nodes'), item]
  } else {
    setCanvasFields(item, editableCanvasFields.edge, fields)
    doc.edges = [...entries(doc, 'edges'), item]
  }
  return id
}

function applyEditItem(doc: Record<string, unknown>, id: string, changes: unknown): void {
  if (!isRecord(changes) || !Object.keys(changes).length) throw new Error('Canvas changes must be a non-empty object')
  const node = entries(doc, 'nodes').find(item => item.id === id)
  const item = node ?? entries(doc, 'edges').find(item => item.id === id)
  if (!item) throw new Error(`No Canvas node or edge with ID ${id}`)
  const fields = node ? [...geometry, 'color', ...editableCanvasFields[String(node.type)]] : editableCanvasFields.edge
  setCanvasFields(item, fields, changes)
}

function applyRemoveItem(doc: Record<string, unknown>, id: string): void {
  const nodes = entries(doc, 'nodes')
  const nodeIdx = nodes.findIndex(item => item.id === id)
  if (nodeIdx >= 0) {
    doc.nodes = nodes.filter(item => item.id !== id)
    // Also remove edges attached to the removed node so the canvas stays valid.
    if (doc.edges !== undefined) {
      doc.edges = entries(doc, 'edges').filter(edge => edge.fromNode !== id && edge.toNode !== id)
    }
    return
  }
  const edges = entries(doc, 'edges')
  const edgeIdx = edges.findIndex(item => item.id === id)
  if (edgeIdx >= 0) {
    doc.edges = edges.filter(item => item.id !== id)
    return
  }
  throw new Error(`No Canvas node or edge with ID ${id}`)
}

export function addCanvasItem(content: string, kind: 'node' | 'edge', input: unknown): { content: string; id: string } {
  const doc: unknown = JSON.parse(content)
  if (!isRecord(doc)) throw new Error('Expected a Canvas object')
  const id = applyAddItem(doc, kind, input)
  validateCanvas(doc)
  return { content: JSON.stringify(doc, null, 2) + '\n', id }
}

export function editCanvasDocument(content: string, id: string, changes: unknown): string {
  const doc: unknown = JSON.parse(content)
  if (!isRecord(doc)) throw new Error('Expected a Canvas object')
  validateCanvas(doc)
  applyEditItem(doc, id, changes)
  validateCanvas(doc)
  return JSON.stringify(doc, null, 2) + '\n'
}

export function mutateCanvasDocument(
  content: string,
  operations: readonly CanvasMutationOp[],
): { content: string; ids: string[] } {
  if (!operations.length) throw new Error('Expected at least one Canvas operation')
  const doc: unknown = JSON.parse(content)
  if (!isRecord(doc)) throw new Error('Expected a Canvas object')
  validateCanvas(doc)
  const ids: string[] = []
  for (const op of operations) {
    if (op.op === 'add_node') ids.push(applyAddItem(doc, 'node', op.item))
    else if (op.op === 'add_edge') ids.push(applyAddItem(doc, 'edge', op.item))
    else if (op.op === 'edit') {
      applyEditItem(doc, op.id, op.changes)
      ids.push(op.id)
    } else if (op.op === 'remove') {
      applyRemoveItem(doc, op.id)
      ids.push(op.id)
    } else {
      throw new Error(`Unsupported Canvas operation: ${JSON.stringify(op)}`)
    }
  }
  validateCanvas(doc)
  return { content: JSON.stringify(doc, null, 2) + '\n', ids }
}

export function rewriteCanvasFileRefs(
  content: string,
  fromPath: string,
  toPath: string,
  caseInsensitive: boolean,
): { content: string; changed: boolean } {
  let doc: unknown
  try {
    doc = JSON.parse(content)
  } catch {
    return { content, changed: false }
  }
  if (!isRecord(doc)) return { content, changed: false }
  const normFrom = normalizeVaultPath(fromPath)
  const normTo = normalizeVaultPath(toPath)
  const key = (v: string) => (caseInsensitive ? foldCase(normalizeVaultPath(v)) : normalizeVaultPath(v))
  const targetKey = key(normFrom)
  let changed = false
  for (const node of entries(doc, 'nodes')) {
    if (node.type === 'file' && typeof node.file === 'string' && key(node.file) === targetKey) {
      node.file = normTo
      changed = true
    }
  }
  if (!changed) return { content, changed: false }
  return { content: JSON.stringify(doc, null, 2) + '\n', changed: true }
}

export function validateVaultDocument(file: string, content: string): void {
  const ext = path.extname(file).toLowerCase()
  if (ext !== '.base' && ext !== '.canvas') return
  const doc: unknown = ext === '.canvas' ? JSON.parse(content) : parseYaml(content)
  if (!isRecord(doc)) throw new Error(`Expected a top-level object in ${ext} file`)
  if (ext === '.canvas') return validateCanvas(doc)
  for (const view of entries(doc, 'views')) {
    if (typeof view.type !== 'string' || typeof view.name !== 'string') {
      throw new Error('Each Bases view needs a type and name')
    }
    const columns = Array.isArray(view.order) ? view.order : []
    const sorts = entries(view, 'sort')
    for (const sort of sorts) {
      if (typeof sort.property !== 'string' || !['ASC', 'DESC'].includes(String(sort.direction))) {
        throw new Error(`Invalid sort in Bases view ${view.name}. Supply a property and ASC or DESC.`)
      }
    }
    for (const column of [...columns, ...sorts.map(sort => sort.property)]) {
      if (typeof column === 'string' && column.startsWith('formula.') &&
          !(isRecord(doc.formulas) && Object.hasOwn(doc.formulas, column.slice(8)))) {
        throw new Error(`Undefined ${column} in Bases view ${view.name}`)
      }
    }
  }
}
