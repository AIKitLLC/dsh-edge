/** Read-only AI Kit Studio directory projections used by the DSH Cloud workspace switcher. */

import type { McpCallResult } from './edge-mcp-tools.ts'

export interface StudioOrganizationSummary {
  id: number
  name: string
  publicId?: string
}

export interface StudioProjectSummary {
  id: number
  publicId: string
  title: string
  status?: string
  isArchived?: boolean
  description?: string
  type?: string
  updatedAt?: string
  chatCount?: number
}

export interface StudioChatSummary {
  id: string
  title: string
  createdAt?: string
  lastActiveAt?: string
  agentName?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract the JSON operation result from a Studio MCP tool result. */
export function studioResultJson(result: McpCallResult): unknown {
  if (result.isError === true) throw new Error('AI Kit Studio returned an MCP tool error.')
  if (result.structuredContent !== undefined) return result.structuredContent
  for (const block of result.content) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    try { return JSON.parse(block.text) as unknown } catch { /* try the next content block */ }
  }
  throw new Error('AI Kit Studio returned no JSON result.')
}

function resultData(result: McpCallResult): unknown[] {
  const value = studioResultJson(result)
  if (Array.isArray(value)) return value
  if (isRecord(value) && Array.isArray(value.data)) return value.data
  throw new Error('AI Kit Studio returned an unexpected list shape.')
}

export function studioOrganizationsFromResult(result: McpCallResult): StudioOrganizationSummary[] {
  const rows = resultData(result)
  return rows.flatMap(row => {
    if (!isRecord(row) || typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id <= 0 || typeof row.name !== 'string') return []
    return [{
      id: row.id,
      name: row.name.slice(0, 160),
      ...(typeof row.publicId === 'string' ? { publicId: row.publicId } : {}),
    }]
  })
}

export function studioProjectsFromResult(result: McpCallResult): StudioProjectSummary[] {
  const rows = resultData(result)
  return rows.flatMap(row => {
    if (!isRecord(row) || typeof row.id !== 'number' || typeof row.publicId !== 'string' || typeof row.title !== 'string') return []
    // Public ids become path segments in DSH; only allow a conservative identifier set.
    if (!/^[A-Za-z0-9_-]{1,80}$/u.test(row.publicId)) return []
    return [{
      id: row.id,
      publicId: row.publicId,
      title: row.title.trim().slice(0, 120) || 'Untitled project',
      ...(typeof row.status === 'string' ? { status: row.status.slice(0, 40) } : {}),
      ...(typeof row.isArchived === 'boolean' ? { isArchived: row.isArchived } : {}),
      ...(typeof row.description === 'string' && row.description.trim().length > 0 ? { description: row.description.trim().slice(0, 800) } : {}),
      ...(typeof row.type === 'string' ? { type: row.type.slice(0, 40) } : {}),
      ...(typeof row.updatedAt === 'string' ? { updatedAt: row.updatedAt } : {}),
      ...(isRecord(row._count) && typeof row._count.totalChatSessions === 'number'
        ? { chatCount: row._count.totalChatSessions }
        : {}),
    }]
  })
}

export function studioChatsFromResult(result: McpCallResult): StudioChatSummary[] {
  const rows = resultData(result)
  return rows.flatMap(row => {
    if (!isRecord(row) || (typeof row.id !== 'string' && typeof row.id !== 'number') || typeof row.title !== 'string') return []
    const agent = isRecord(row.agent) && typeof row.agent.agentName === 'string' ? row.agent.agentName.slice(0, 160) : undefined
    return [{
      id: String(row.id),
      title: row.title.trim().slice(0, 200) || 'Untitled chat',
      ...(typeof row.createdAt === 'string' ? { createdAt: row.createdAt } : {}),
      ...(typeof row.lastActiveAt === 'string' ? { lastActiveAt: row.lastActiveAt } : {}),
      ...(agent === undefined ? {} : { agentName: agent }),
    }]
  })
}

export function studioProjectWorkspacePath(publicId: string): string {
  return `/workspace/studio/${publicId}`
}
