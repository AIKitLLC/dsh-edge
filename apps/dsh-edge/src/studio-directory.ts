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
  agentIdentifier?: string
  createdAt?: string
  lastActiveAt?: string
  agentName?: string
}

export interface StudioChatSessionRecord {
  sessionId: string
  title: string
  agentIdentify?: string
  createdAt?: string
  updatedAt?: string
}

export interface StudioChatMessage {
  id?: string
  role: string
  content: string
}

export interface StudioChatMessagePage {
  messages: StudioChatMessage[]
  hasMore: boolean
  nextBefore?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract the JSON operation result from a Studio MCP tool result. */
export function studioResultJson(result: McpCallResult): unknown {
  if (result.isError === true) {
    const detail = result.content.flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join(' ').slice(0, 300)
    throw new Error('AI Kit Studio returned an MCP tool error.' + (detail === '' ? '' : ': ' + detail))
  }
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
      ...(typeof row.agentIdentifier === 'string' ? { agentIdentifier: row.agentIdentifier } : {}),
      ...(typeof row.createdAt === 'string' ? { createdAt: row.createdAt } : {}),
      ...(typeof row.lastActiveAt === 'string' ? { lastActiveAt: row.lastActiveAt } : {}),
      ...(agent === undefined ? {} : { agentName: agent }),
    }]
  })
}

function studioDataObject(result: McpCallResult): Record<string, unknown> {
  const value = studioResultJson(result)
  if (isRecord(value) && isRecord(value.data)) return value.data
  if (isRecord(value)) return value
  throw new Error('AI Kit Studio returned an unexpected data shape.')
}

/** Real chat-session records (with the session id the message endpoint takes). */
export function studioChatSessionRecordsFromResult(result: McpCallResult): StudioChatSessionRecord[] {
  const data = studioDataObject(result)
  if (!Array.isArray(data.sessions)) return []
  return data.sessions.flatMap(row => {
    if (!isRecord(row) || typeof row.sessionId !== 'string' || typeof row.title !== 'string') return []
    return [{
      sessionId: row.sessionId,
      title: row.title.trim().slice(0, 200) || 'Untitled chat',
      ...(typeof row.agentIdentify === 'string' ? { agentIdentify: row.agentIdentify } : {}),
      ...(typeof row.createdAt === 'string' ? { createdAt: row.createdAt } : {}),
      ...(typeof row.updatedAt === 'string' ? { updatedAt: row.updatedAt } : {}),
    }]
  })
}

/** Resolve the real chat-session id for an agent-instance chat identifier. */
export function studioSessionIdFromAgentResult(result: McpCallResult): string | undefined {
  const find = (value: unknown, depth: number): string | undefined => {
    if (depth > 5) return undefined
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = find(item, depth + 1)
        if (found !== undefined) return found
      }
      return undefined
    }
    if (!isRecord(value)) return undefined
    for (const key of ['sessionId', 'chatSessionId']) {
      if (typeof value[key] === 'string' && value[key] !== '') return value[key]
    }
    for (const key of ['data', 'session', 'chatSession', 'chat', 'result', 'sessions', 'items']) {
      if (key in value) {
        const found = find(value[key], depth + 1)
        if (found !== undefined) return found
      }
    }
    return undefined
  }
  return find(studioResultJson(result), 0)
}

/** Extract a short-lived GitHub token returned by Studio's repository token mint. */
export function studioGitHubTokenFromResult(result: McpCallResult): string | undefined {
  const find = (value: unknown, depth: number): string | undefined => {
    if (depth > 5) return undefined
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = find(item, depth + 1)
        if (found !== undefined) return found
      }
      return undefined
    }
    if (!isRecord(value)) return undefined
    for (const key of ['token', 'accessToken', 'githubToken']) {
      if (typeof value[key] === 'string' && value[key] !== '') return value[key]
    }
    for (const key of ['data', 'result', 'credentials']) {
      if (key in value) {
        const found = find(value[key], depth + 1)
        if (found !== undefined) return found
      }
    }
    return undefined
  }
  return find(studioResultJson(result), 0)
}

/** One compact transcript page from a Studio chat Durable Object. */
export function studioChatMessagesFromResult(result: McpCallResult): StudioChatMessagePage {
  const data = studioDataObject(result)
  const messages = Array.isArray(data.messages) ? data.messages.flatMap(row => {
    if (!isRecord(row) || typeof row.role !== 'string' || typeof row.content !== 'string') return []
    return [{ ...(typeof row.id === 'string' ? { id: row.id } : {}), role: row.role, content: row.content }]
  }) : []
  return {
    messages,
    hasMore: data.hasMore === true,
    ...(typeof data.nextBefore === 'string' ? { nextBefore: data.nextBefore } : {}),
  }
}

export function studioProjectWorkspacePath(publicId: string): string {
  return `/workspace/studio/${publicId}`
}
