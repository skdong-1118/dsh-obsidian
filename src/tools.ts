import { registerKnap } from './knap.js'
import { registerDefuddle } from './defuddle.js'
import { registerHeadless } from './headless.js'
import { registerTool } from './register-tool.js'
import { workflows, type Workflow } from './cli-workflows.js'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { baseFormats, type VaultAccess } from './access.js'
import type { JsonValue } from './json-value.js'
import type { VaultRegistry } from './plugin/vault-registry.js'

export interface RegisterToolsOptions {
  clientVaultName?: string
  registry?: VaultRegistry
}

function obsidianUri(vaultName: string | undefined, filePath: string): string {
  if (!vaultName) return ''
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(filePath)}`
}

function appendLink(text: string, vaultName: string | undefined, filePath: string): string {
  const uri = obsidianUri(vaultName, filePath)
  return uri ? `${text}\n${uri}` : text
}

export function registerTools(
  ctx: Context,
  access: VaultAccess,
  companions: readonly string[] = [],
  options: RegisterToolsOptions = {},
): () => void {
  const registry = options.registry
  const multiVault = Boolean(registry?.isMultiVault)

  const resolveTarget = (vaultArg?: unknown): { access: VaultAccess; clientVaultName?: string } => {
    if (registry) {
      const entry = registry.resolve(typeof vaultArg === 'string' ? vaultArg : undefined)
      return { access: entry.access, clientVaultName: entry.clientVaultName ?? options.clientVaultName }
    }
    return { access, clientVaultName: options.clientVaultName }
  }

  const withVault = (params: ParameterSchemaSpec): ParameterSchemaSpec =>
    multiVault && registry
      ? {
          ...params,
          vault: {
            type: 'string',
            enum: registry.names,
            description: `Target vault name (${registry.names.join(', ')}). Omit to use the default vault "${registry.primary.name}".`,
          },
        }
      : params

  const unregister: Array<() => void> = []

  if (multiVault && registry) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_vaults_list',
      description: 'List all configured Obsidian vaults available to this DSH plugin.',
      parameters: {},
      output: {
        schema: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              name: { type: 'string', required: true },
              path: { type: 'string', required: true },
              isDefault: { type: 'boolean', required: true },
              clientVaultName: { type: 'string' },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.map((v) => `${v.name}${v.isDefault ? ' (default)' : ''}: ${v.path}`).join('\n'),
        }],
      },
      execute: async () => registry.list(),
    })))
  }

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_list',
    description: 'List vault files by extension, optionally under a subdirectory. Defaults to Markdown notes.',
    parameters: withVault({
      dir: { type: 'string', description: 'Subdirectory relative to the vault root.' },
      ext: { type: 'string', description: 'File extension without the dot, e.g. md, base, or canvas (default md).' },
      limit: { type: 'integer', description: 'Maximum files to return (default 200).' },
    }),
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            title: { type: 'string', required: true },
          },
        },
      },
      render: (_args: any, value: any) => value.length === 0
        ? [{ type: 'text', text: 'No files found.' }]
        : [{ type: 'text', text: value.map((n: any) => `${n.path} (${n.title})`).join('\n') }],
    },
    execute: (args: any) => resolveTarget(args.vault).access.list(args.dir, args.limit, args.ext),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_search',
    description: 'Search the Obsidian vault by full-text substring and/or metadata (tag, frontmatter properties). Pass an empty query with tag or frontmatter to filter by metadata alone.',
    parameters: withVault({
      query: { type: 'string', required: true, description: 'Case-insensitive substring to search for (may be empty when tag or frontmatter filter is provided).' },
      dir: { type: 'string', description: 'Subdirectory to limit the search to.' },
      tag: { type: 'string', description: 'Optional tag filter (e.g. "project/v2" or "#project", matches nested tags).' },
      frontmatter: { type: 'object', additionalProperties: true, description: 'Optional frontmatter key/value filter, e.g. {"status":"active"}.' },
      context: { type: 'integer', description: 'Lines of context before/after each match (default 1).' },
      limit: { type: 'integer', description: 'Maximum matches to return (default 50).' },
    }),
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            line: { type: 'integer', required: true },
            lineText: { type: 'string', required: true },
            contextBefore: { type: 'array', required: true, items: { type: 'string' } },
            contextAfter: { type: 'array', required: true, items: { type: 'string' } },
          },
        },
      },
      render: (args: any, value: any) => {
        const vaultName = resolveTarget(args?.vault).clientVaultName
        return value.length === 0
          ? [{ type: 'text', text: 'No matches.' }]
          : [{
            type: 'text',
            text: value.map((h: any) => {
              const uri = obsidianUri(vaultName, h.path)
              return uri ? `${h.path}:${h.line}: ${h.lineText} (${uri})` : `${h.path}:${h.line}: ${h.lineText}`
            }).join('\n'),
          }]
      },
    },
    execute: (args: any, execution) => resolveTarget(args.vault).access.search(
      args.query,
      {
        dir: args.dir,
        context: args.context,
        limit: args.limit,
        ...(args.tag !== undefined ? { tag: args.tag } : {}),
        ...(args.frontmatter !== undefined ? { frontmatter: args.frontmatter } : {}),
      },
      execution.signal,
    ),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_read',
    description: 'Read a Markdown note, Bases YAML, or Canvas JSON by path relative to the vault root. Supports full note, outline, frontmatter, specific heading section, or line range.',
    parameters: withVault({
      path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
      mode: { type: 'string', enum: ['full', 'outline', 'frontmatter', 'section', 'range'], description: 'Read mode (default full).' },
      heading: { type: 'string', description: 'Heading text (or "Parent > Child") to read when mode is section.' },
      startLine: { type: 'integer', description: '1-based start line when mode is range.' },
      endLine: { type: 'integer', description: '1-based inclusive end line when mode is range.' },
    }),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          title: { type: 'string', required: true },
          frontmatter: { type: 'json', required: true },
          content: { type: 'string', required: true },
          etag: { type: 'string' },
          wordCount: {
            type: 'object', additionalProperties: false,
            properties: {
              words: { type: 'integer', required: true },
              characters: { type: 'integer', required: true },
              lines: { type: 'integer', required: true },
            },
          },
        },
      },
      render: (args: any, value: any) => [{
        type: 'text',
        text: appendLink(value.content, resolveTarget(args?.vault).clientVaultName, value.path),
      }],
    },
    execute: (args: any) => {
      const target = resolveTarget(args.vault).access
      const hasSlice = args.mode !== undefined || args.heading !== undefined || args.startLine !== undefined || args.endLine !== undefined
      return hasSlice
        ? target.read(args.path, { mode: args.mode, heading: args.heading, startLine: args.startLine, endLine: args.endLine })
        : target.read(args.path)
    },
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_frontmatter',
    description: 'Read only the YAML frontmatter (properties) of a note.',
    parameters: withVault({
      path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
    }),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          data: { type: 'json', required: true },
          raw: { type: 'json', required: true },
          etag: { type: 'string' },
        },
      },
      render: (_args: any, value: any) => [{ type: 'text', text: typeof value.raw === 'string' ? value.raw : JSON.stringify(value.raw) }],
    },
    execute: (args: any) => resolveTarget(args.vault).access.frontmatter(args.path),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_backlinks',
    description: 'Find notes that link to the given note via [[wikilinks]].',
    parameters: withVault({
      path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
    }),
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            title: { type: 'string', required: true },
            snippet: { type: 'string', required: true },
          },
        },
      },
      render: (_args: any, value: any) => value.length === 0
        ? [{ type: 'text', text: 'No backlinks.' }]
        : [{ type: 'text', text: value.map((b: any) => `${b.path}: ${b.snippet}`).join('\n') }],
    },
    execute: (args: any, execution) => resolveTarget(args.vault).access.backlinks(args.path, execution.signal),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_write',
    description: 'Create or overwrite a Markdown note, Bases YAML (.base), or JSON Canvas (.canvas). Parent directories are created as needed. Pass expectedEtag to guard against overwriting concurrent edits.',
    parameters: withVault({
      path: { type: 'string', required: true, description: 'Path relative to the vault root, including the file extension.' },
      content: { type: 'string', required: true, description: 'Complete file contents. For Bases, use YAML with named views. For Canvas, use JSON with nodes and edges referencing node IDs.' },
      expectedEtag: { type: 'string', description: 'Optional ETag returned by obsidian_read to prevent overwriting concurrent changes.' },
    }),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          created: { type: 'boolean', required: true },
          etag: { type: 'string' },
        },
      },
      render: (args: any, value: any) => [{
        type: 'text',
        text: appendLink(`${value.created ? 'Created' : 'Updated'} ${value.path}`, resolveTarget(args?.vault).clientVaultName, value.path),
      }],
    },
    execute: (args: any) => {
      const target = resolveTarget(args.vault).access
      return args.expectedEtag !== undefined
        ? target.write(args.path, args.content, { expectedEtag: args.expectedEtag })
        : target.write(args.path, args.content)
    },
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_append',
    description: 'Append text to the end of a note, creating it if it does not exist.',
    parameters: withVault({
      path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
      content: { type: 'string', required: true, description: 'Text to append.' },
    }),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          etag: { type: 'string' },
        },
      },
      render: (args: any, value: any) => [{
        type: 'text',
        text: appendLink(`Appended to ${value.path}`, resolveTarget(args?.vault).clientVaultName, value.path),
      }],
    },
    execute: (args: any) => resolveTarget(args.vault).access.append(args.path, args.content),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_move',
    description: 'Move or rename a note. [[wikilinks]], Markdown links, and Canvas file references pointing to it are updated automatically.',
    parameters: withVault({
      from: { type: 'string', required: true, description: 'Current path relative to the vault root.' },
      to: { type: 'string', required: true, description: 'Destination path relative to the vault root.' },
    }),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          from: { type: 'string', required: true },
          to: { type: 'string', required: true },
          linksUpdated: { type: 'boolean', required: true },
        },
      },
      render: (args: any, value: any) => [{
        type: 'text',
        text: appendLink(`Moved ${value.from} to ${value.to}${value.linksUpdated ? ' (links updated)' : ''}`, resolveTarget(args?.vault).clientVaultName, value.to),
      }],
    },
    execute: (args: any, execution) => resolveTarget(args.vault).access.move(args.from, args.to, execution.signal),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_delete',
    description: 'Move a note to the vault trash (.trash/). Reversible; never permanently deletes.',
    parameters: withVault({
      path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
    }),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          trashedTo: { type: 'string', required: true },
        },
      },
      render: (_args: any, value: any) => [{ type: 'text', text: `Trashed ${value.path} to ${value.trashedTo}` }],
    },
    execute: (args: any) => resolveTarget(args.vault).access.delete(args.path),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_set_property',
    description: 'Set or update a single frontmatter property (YAML) on a note.',
    parameters: withVault({
      path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
      key: { type: 'string', required: true, description: 'Property name.' },
      value: { type: 'json', required: true, description: 'Property value (string, number, boolean, or list).' },
    }),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          data: { type: 'json', required: true },
          raw: { type: 'json', required: true },
          etag: { type: 'string' },
        },
      },
      render: (_args: any, value: any) => [{ type: 'text', text: typeof value.raw === 'string' ? value.raw : JSON.stringify(value.raw) }],
    },
    execute: (args: any) => resolveTarget(args.vault).access.setProperty(args.path, args.key, args.value),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_delete_property',
    description: 'Remove a frontmatter property from a note.',
    parameters: withVault({
      path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
      key: { type: 'string', required: true, description: 'Property name.' },
    }),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          data: { type: 'json', required: true },
          raw: { type: 'json', required: true },
          etag: { type: 'string' },
        },
      },
      render: (_args: any, value: any) => [{ type: 'text', text: typeof value.raw === 'string' ? value.raw : JSON.stringify(value.raw) }],
    },
    execute: (args: any) => resolveTarget(args.vault).access.deleteProperty(args.path, args.key),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_tags',
    description: 'List all tags in the vault with usage counts.',
    parameters: withVault({
      dir: { type: 'string', description: 'Subdirectory relative to the vault root.' },
    }),
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            tag: { type: 'string', required: true },
            count: { type: 'integer', required: true },
          },
        },
      },
      render: (_args: any, value: any) => value.length === 0
        ? [{ type: 'text', text: 'No tags found.' }]
        : [{ type: 'text', text: value.map((t: any) => `${t.tag} (${t.count})`).join('\n') }],
    },
    execute: (args: any, execution) => resolveTarget(args.vault).access.listTags({ dir: args.dir }, execution.signal),
  })))

  unregister.push(registerTool(ctx, defineTool({
    name: 'obsidian_canvas_edit',
    description: 'Edit an existing Canvas node or edge by ID. Supply only the fields to change.',
    parameters: withVault({
      path: { type: 'string', required: true, description: 'Vault-relative .canvas path.' },
      id: { type: 'string', required: true, description: 'Existing node or edge ID.' },
      changes: { type: 'json', required: true, description: 'Object of fields, e.g. {"text":"Final review"}, {"x":240}, or {"toNode":"other-id","label":"Next"}. ID and type are fixed.' },
    }),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          id: { type: 'string', required: true },
        },
      },
      render: (_args, result) => [{ type: 'text', text: `Updated ${result.id} in ${result.path}` }],
    },
    execute: (args: any) => resolveTarget(args.vault).access.editCanvas(args.path, args.id, args.changes),
  })))

  for (const kind of ['node', 'edge'] as const) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_canvas_add_' + kind,
      description: kind === 'node'
        ? 'Append a JSON Canvas node to the top layer. Supply its type, position, size and content. Omit id to generate one.'
        : 'Connect two existing Canvas nodes by their IDs. Omit the edge id to generate one.',
      parameters: withVault({
        path: { type: 'string', required: true, description: 'Vault-relative .canvas path.' },
        item: {
          type: 'json', required: true, description: kind === 'node'
            ? 'Node object, e.g. {"type":"text","x":0,"y":0,"width":200,"height":80,"text":"Review"}.'
            : 'Edge object with fromNode and toNode IDs and optional ends, sides, color and label.',
        },
      }),
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            id: { type: 'string', required: true },
          },
        },
        render: (_args, result) => [{ type: 'text', text: `Added ${result.id} to ${result.path}` }],
      },
      execute: (args: any) => resolveTarget(args.vault).access.addCanvasItem(args.path, kind, args.item),
    })))
  }

  // --- Headless Linux-native Obsidian tools (no Desktop GUI required) ---

  if (access.patch) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_patch',
      description: 'Apply one or more exact search-and-replace edits to a note without rewriting the entire file. Supports expectedEtag for conflict safety.',
      parameters: withVault({
        path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
        edits: {
          type: 'array', required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              find: { type: 'string', required: true, description: 'Exact text to locate.' },
              replace: { type: 'string', required: true, description: 'Replacement text.' },
              replaceAll: { type: 'boolean', description: 'Replace all occurrences instead of requiring a unique match.' },
            },
          },
          description: 'Ordered list of exact find/replace edits.',
        },
        expectedEtag: { type: 'string', description: 'Optional ETag from obsidian_read to guard against concurrent external edits.' },
      }),
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            applied: { type: 'integer', required: true },
            etag: { type: 'string', required: true },
          },
        },
        render: (args: any, result) => [{
          type: 'text',
          text: appendLink(`Patched ${result.path} (${result.applied} change${result.applied === 1 ? '' : 's'})`, resolveTarget(args?.vault).clientVaultName, result.path),
        }],
      },
      execute: (args: any) => resolveTarget(args.vault).access.patch!(args.path, args.edits, args.expectedEtag),
    })))
  }

  if (access.editSection) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_edit_section',
      description: 'Append, prepend, or replace content under a specific Markdown heading (or prepend right after YAML frontmatter when heading is omitted).',
      parameters: withVault({
        path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
        heading: { type: 'string', description: 'Target heading text (or "Parent > Child"). Omit to target the note body.' },
        position: { type: 'string', required: true, enum: ['append', 'prepend', 'replace'], description: 'How to modify the target section.' },
        content: { type: 'string', required: true, description: 'Markdown content to insert or replace with.' },
        createHeading: { type: 'boolean', description: 'Create the heading at the end of the note if it does not exist.' },
        headingLevel: { type: 'integer', description: 'Heading level 1-6 when createHeading is true (default 2).' },
        inline: { type: 'boolean', description: 'Insert without adding a separating newline.' },
        expectedEtag: { type: 'string', description: 'Optional ETag from obsidian_read to guard against concurrent edits.' },
      }),
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            etag: { type: 'string', required: true },
          },
        },
        render: (args: any, result) => [{
          type: 'text',
          text: appendLink(`Edited section in ${result.path}`, resolveTarget(args?.vault).clientVaultName, result.path),
        }],
      },
      execute: (args: any) => resolveTarget(args.vault).access.editSection!(args.path, {
        heading: args.heading,
        position: args.position,
        content: args.content,
        createHeading: args.createHeading,
        headingLevel: args.headingLevel,
        inline: args.inline,
      }, args.expectedEtag),
    })))
  }

  if (access.updateProperties) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_properties_batch',
      description: 'Atomically set and/or remove multiple YAML frontmatter properties on a note in one operation, preserving comments and line endings.',
      parameters: withVault({
        path: { type: 'string', required: true, description: 'Path relative to the vault root.' },
        set: { type: 'object', additionalProperties: true, description: 'Key/value pairs to set in frontmatter.' },
        remove: { type: 'array', items: { type: 'string' }, description: 'Property keys to remove from frontmatter.' },
        expectedEtag: { type: 'string', description: 'Optional ETag from obsidian_read to guard against concurrent edits.' },
      }),
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            data: { type: 'json', required: true },
            raw: { type: 'json', required: true },
            etag: { type: 'string' },
          },
        },
        render: (_args: any, value: any) => [{ type: 'text', text: typeof value.raw === 'string' ? value.raw : JSON.stringify(value.raw) }],
      },
      execute: (args: any) => resolveTarget(args.vault).access.updateProperties!(args.path, args.set, args.remove, args.expectedEtag),
    })))
  }

  if (access.graph) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_graph',
      description: 'Query the in-memory vault link graph: outgoing links of a note, unresolved links, orphan notes (no incoming links), or dead-end notes (no outgoing links).',
      parameters: withVault({
        kind: { type: 'string', required: true, enum: ['links', 'unresolved', 'orphans', 'deadends'], description: 'Graph query kind.' },
        path: { type: 'string', description: 'Vault-relative note path (required when kind is "links").' },
      }),
      output: {
        schema: { type: 'json' },
        render: (_args, value: any) => {
          if (value.kind === 'links') {
            return [{
              type: 'text',
              text: value.links.length === 0
                ? 'No outgoing links.'
                : value.links.map((l: any) => `L${l.line}: ${l.target} -> ${l.resolved ?? '(unresolved)'}`).join('\n'),
            }]
          }
          if (value.kind === 'unresolved') {
            return [{
              type: 'text',
              text: value.links.length === 0
                ? 'No unresolved links.'
                : value.links.map((l: any) => `${l.target} (${l.count}): ${l.sources.join(', ')}`).join('\n'),
            }]
          }
          return [{
            type: 'text',
            text: value.paths.length === 0 ? `No ${value.kind}.` : value.paths.join('\n'),
          }]
        },
      },
      execute: (args: any, execution) => resolveTarget(args.vault).access.graph!(args.kind, args.path, execution.signal) as unknown as Promise<JsonValue>,
    })))
  }

  if (access.vaultMetadata) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_vault_metadata',
      description: 'Inspect vault-wide frontmatter property keys (with frequency and inferred types) or note aliases from the in-memory index.',
      parameters: withVault({
        kind: { type: 'string', required: true, enum: ['properties', 'aliases'], description: 'Metadata kind to list.' },
        dir: { type: 'string', description: 'Optional subdirectory to scope the query.' },
      }),
      output: {
        schema: { type: 'json' },
        render: (_args, value: any) => {
          if (value.kind === 'properties') {
            return [{
              type: 'text',
              text: value.properties.length === 0
                ? 'No properties found.'
                : value.properties.map((p: any) => `${p.name} (${p.count}) [${p.types.join(', ')}]`).join('\n'),
            }]
          }
          return [{
            type: 'text',
            text: value.aliases.length === 0
              ? 'No aliases found.'
              : value.aliases.map((a: any) => `${a.alias} -> ${a.path}`).join('\n'),
          }]
        },
      },
      execute: (args: any, execution) => resolveTarget(args.vault).access.vaultMetadata!(args.kind, args.dir, execution.signal) as unknown as Promise<JsonValue>,
    })))
  }

  if (access.daily) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_daily_note',
      description: 'Headless daily note workflow powered by .obsidian/daily-notes.json: resolve path, read, append, or prepend (optionally under a heading, creating from template if configured).',
      parameters: withVault({
        action: { type: 'string', required: true, enum: ['path', 'read', 'append', 'prepend'], description: 'Action to perform.' },
        date: { type: 'string', description: 'Optional ISO date (e.g. 2026-12-30). Defaults to today.' },
        content: { type: 'string', description: 'Content to insert for append/prepend.' },
        heading: { type: 'string', description: 'Optional heading section inside the daily note.' },
        createHeading: { type: 'boolean', description: 'Create the heading if missing.' },
        inline: { type: 'boolean', description: 'Insert without adding a separating newline.' },
        createIfMissing: { type: 'boolean', description: 'When reading, create the daily note from template if it does not exist.' },
      }),
      output: {
        schema: { type: 'json' },
        render: (args: any, value: any) => {
          const vaultName = resolveTarget(args?.vault).clientVaultName
          if (value.content !== undefined) return [{ type: 'text', text: appendLink(value.content, vaultName, value.path) }]
          return [{ type: 'text', text: appendLink(`${value.path} (${value.exists ? 'exists' : 'missing'})`, vaultName, value.path) }]
        },
      },
      execute: (args: any) => resolveTarget(args.vault).access.daily!(args.action, {
        date: args.date,
        content: args.content,
        heading: args.heading,
        createHeading: args.createHeading,
        inline: args.inline,
        createIfMissing: args.createIfMissing,
      }) as unknown as Promise<JsonValue>,
    })))
  }

  if (access.queryTasks) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_tasks_query',
      description: 'Query Markdown tasks across the vault, a folder, a single note, or a daily note using the in-memory index.',
      parameters: withVault({
        path: { type: 'string', description: 'Single vault-relative note path.' },
        dir: { type: 'string', description: 'Subdirectory to filter tasks.' },
        daily: { type: 'boolean', description: 'Target today\'s (or date\'s) daily note.' },
        date: { type: 'string', description: 'Optional ISO date when daily is true.' },
        todo: { type: 'boolean', description: 'Only incomplete tasks ([ ]).' },
        done: { type: 'boolean', description: 'Only completed/non-space tasks.' },
        status: { type: 'string', description: 'Exact single status character to match, e.g. "x", " ", "/".' },
        heading: { type: 'string', description: 'Filter tasks under a specific heading.' },
        query: { type: 'string', description: 'Case-insensitive substring filter on task text.' },
        limit: { type: 'integer', description: 'Maximum tasks to return (default 200).' },
      }),
      output: {
        schema: { type: 'array', items: { type: 'json' } },
        render: (_args, value: any) => value.length === 0
          ? [{ type: 'text', text: 'No matching tasks.' }]
          : [{ type: 'text', text: value.map((t: any) => `${t.path}:${t.line} [${t.status}] ${t.text}`).join('\n') }],
      },
      execute: (args: any, execution) => resolveTarget(args.vault).access.queryTasks!(args, execution.signal) as unknown as Promise<JsonValue[]>,
    })))
  }

  if (access.updateTask) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_task_update',
      description: 'Safely toggle or update a Markdown task checkbox at a specific line in a note or daily note.',
      parameters: withVault({
        path: { type: 'string', description: 'Vault-relative note path (omit when daily is true).' },
        daily: { type: 'boolean', description: 'Target today\'s (or date\'s) daily note.' },
        date: { type: 'string', description: 'Optional ISO date when daily is true.' },
        line: { type: 'integer', required: true, description: '1-based line number of the task.' },
        toggle: { type: 'boolean', description: 'Toggle between [ ] and [x].' },
        done: { type: 'boolean', description: 'Mark completed [x].' },
        todo: { type: 'boolean', description: 'Mark incomplete [ ].' },
        status: { type: 'string', description: 'Set a single custom status character, e.g. "/" or "-".' },
        expectedText: { type: 'string', description: 'Optional substring that must appear in the task line to guard against stale line numbers.' },
        expectedEtag: { type: 'string', description: 'Optional ETag to guard against concurrent external edits.' },
      }),
      output: {
        schema: { type: 'json' },
        render: (args: any, value: any) => [{
          type: 'text',
          text: appendLink(`${value.path}:${value.line} [${value.previousStatus}] -> [${value.nextStatus}] ${value.text}`, resolveTarget(args?.vault).clientVaultName, value.path),
        }],
      },
      execute: (args: any) => resolveTarget(args.vault).access.updateTask!(
        { path: args.path, daily: args.daily, date: args.date },
        {
          line: args.line,
          toggle: args.toggle,
          done: args.done,
          todo: args.todo,
          status: args.status,
          expectedText: args.expectedText,
        },
        args.expectedEtag,
      ) as unknown as Promise<JsonValue>,
    })))
  }

  if (access.templates) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_vault_templates',
      description: 'List templates from .obsidian/templates.json, render a template with {{date}}/{{time}}/{{title}} expansion, or create a new note from a template.',
      parameters: withVault({
        action: { type: 'string', required: true, enum: ['list', 'render', 'create'], description: 'Action to perform.' },
        name: { type: 'string', description: 'Template name or vault-relative path (required for render/create).' },
        title: { type: 'string', description: 'Value for {{title}}.' },
        date: { type: 'string', description: 'Optional ISO date for {{date}} tokens.' },
        variables: { type: 'object', additionalProperties: true, description: 'Additional {{key}} string replacements.' },
        outputPath: { type: 'string', description: 'Destination vault-relative path when action is create.' },
        overwrite: { type: 'boolean', description: 'Overwrite destination if it already exists.' },
      }),
      output: {
        schema: { type: 'json' },
        render: (args: any, value: any) => {
          if (value.action === 'list') {
            return [{
              type: 'text',
              text: value.templates.length === 0
                ? 'No templates found.'
                : value.templates.map((t: any) => `${t.name} (${t.path})`).join('\n'),
            }]
          }
          if (value.action === 'render') return [{ type: 'text', text: value.rendered }]
          return [{
            type: 'text',
            text: appendLink(`Created ${value.path} from ${value.templatePath}`, resolveTarget(args?.vault).clientVaultName, value.path),
          }]
        },
      },
      execute: (args: any) => resolveTarget(args.vault).access.templates!(args.action, args) as unknown as Promise<JsonValue>,
    })))
  }

  if (access.trash) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_trash',
      description: 'List files inside the vault .trash/ directory or restore a trashed file back into the vault.',
      parameters: withVault({
        action: { type: 'string', required: true, enum: ['list', 'restore'], description: 'Action to perform.' },
        trashPath: { type: 'string', description: 'Path inside .trash/ to restore (required for restore).' },
        destination: { type: 'string', description: 'Optional custom destination path inside the vault.' },
      }),
      output: {
        schema: { type: 'json' },
        render: (args: any, value: any) => {
          if (value.action === 'list') {
            return [{
              type: 'text',
              text: value.entries.length === 0
                ? 'Trash is empty.'
                : value.entries.map((e: any) => `${e.trashPath} (${e.size} bytes)`).join('\n'),
            }]
          }
          return [{
            type: 'text',
            text: appendLink(`Restored ${value.from} to ${value.restoredTo}`, resolveTarget(args?.vault).clientVaultName, value.restoredTo),
          }]
        },
      },
      execute: (args: any) => resolveTarget(args.vault).access.trash!(args.action, { trashPath: args.trashPath, destination: args.destination }) as unknown as Promise<JsonValue>,
    })))
  }

  if (access.mutateCanvas) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_canvas_mutate',
      description: 'Atomically apply a batch of Canvas operations (add_node, add_edge, edit, remove) to a .canvas file.',
      parameters: withVault({
        path: { type: 'string', required: true, description: 'Vault-relative .canvas path.' },
        operations: {
          type: 'array', required: true,
          items: { type: 'json' },
          description: 'List of operations: {"op":"add_node","item":...}, {"op":"add_edge","item":...}, {"op":"edit","id":"...","changes":...}, {"op":"remove","id":"..."}.',
        },
        expectedEtag: { type: 'string', description: 'Optional ETag to guard against concurrent edits.' },
      }),
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            ids: { type: 'array', required: true, items: { type: 'string' } },
            etag: { type: 'string', required: true },
          },
        },
        render: (_args, result) => [{ type: 'text', text: `Applied ${result.ids.length} Canvas operation(s) to ${result.path}` }],
      },
      execute: (args: any) => resolveTarget(args.vault).access.mutateCanvas!(args.path, args.operations, args.expectedEtag),
    })))
  }

  if (access.gitHistory) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_vault_history',
      description: 'Inspect Git status, commit log, unified diff, or historical note contents when the vault is a Git repository (read-only).',
      parameters: withVault({
        action: { type: 'string', required: true, enum: ['status', 'log', 'diff', 'show'], description: 'Git inspection action.' },
        path: { type: 'string', description: 'Optional vault-relative file or folder path (required for "show").' },
        ref: { type: 'string', description: 'Git commit/ref for "diff" or "show" (default HEAD for show).' },
        limit: { type: 'integer', description: 'Maximum commits for "log" (default 15, max 100).' },
      }),
      output: {
        schema: { type: 'json' },
        render: (_args, value: any) => {
          if (value.action === 'status') {
            if (!value.dirty) return [{ type: 'text', text: `Clean (${value.branch})` }]
            return [{
              type: 'text',
              text: `[${value.branch}]\n` + value.files.map((f: any) => `${f.status} ${f.path}`).join('\n'),
            }]
          }
          if (value.action === 'log') {
            return [{
              type: 'text',
              text: value.commits.length === 0
                ? 'No commits.'
                : value.commits.map((c: any) => `${c.hash.slice(0, 7)} ${c.date.slice(0, 10)} ${c.subject}`).join('\n'),
            }]
          }
          if (value.action === 'diff') {
            return [{ type: 'text', text: value.diff || 'No diff.' }]
          }
          return [{ type: 'text', text: value.content }]
        },
      },
      execute: (args: any, execution) => resolveTarget(args.vault).access.gitHistory!(
        args.action,
        { path: args.path, ref: args.ref, limit: args.limit },
        execution.signal,
      ) as unknown as Promise<JsonValue>,
    })))
  }

  if (access.queryBase) {
    unregister.push(registerTool(ctx, defineTool({
      name: 'obsidian_base_query',
      description: 'Query an Obsidian Bases (.base) view and return its filtered, sorted rows and computed columns. Works natively without Obsidian Desktop, or via Desktop CLI when enabled.',
      parameters: withVault({
        path: { type: 'string', description: 'Exact vault-relative .base path.' },
        file: { type: 'string', description: 'Base file name including .base, e.g. Board.base.' },
        format: { type: 'string', enum: baseFormats, description: 'JSON rows (default), or CSV, TSV, Markdown or paths text.' },
        view: { type: 'string', description: 'Exact view name. Defaults to the first view.' },
      }),
      output: {
        schema: { oneOf: [{ type: 'array', items: { type: 'json' } }, { type: 'string' }] },
        render: (_args, result) => [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }],
      },
      execute: (args: any, execution) => resolveTarget(args.vault).access.queryBase!(
        { path: args.path, file: args.file, format: args.format },
        args.view,
        execution.signal,
      ),
    })))
  }

  if (access.workflow) {
    const execute = access.workflow.bind(access)
    // The filesystem tools with these names retain their existing parameters and return types.
    const existingNames = new Set<Workflow>(['delete', 'move', 'backlinks', 'read', 'append', 'search', 'tags'])
    for (const command of Object.keys(workflows) as Workflow[]) {
      const { description, parameters } = workflows[command]
      unregister.push(registerTool(ctx, defineTool({
        name: (existingNames.has(command) ? 'obsidian_cli_' : 'obsidian_') + command.replace(':', '_'),
        description, parameters,
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: (args, execution) => execute(command, args, execution.signal),
      })))
    }
  }

  if (companions.includes('defuddle')) unregister.push(registerDefuddle(ctx, access.vaultRoot))
  if (companions.includes('knap')) unregister.push(...registerKnap(ctx, access.vaultRoot))
  if (companions.includes('ob')) unregister.push(...registerHeadless(ctx, access.vaultRoot))
  return () => { for (const remove of unregister.reverse()) remove() }
}
