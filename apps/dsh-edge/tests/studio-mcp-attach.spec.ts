import { expect, it, vi } from 'vitest'
vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, RpcTarget: class {} }))
vi.mock('@cloudflare/computer', () => ({ withWorkspace: (base: unknown) => base }))
vi.mock('@cloudflare/computer/backends/worker-shell', () => ({}))
vi.mock('@cloudflare/computer/backends/container-legacy', () => ({
  LegacyContainerBackend: class {},
  withLegacyWorkspaceContainer: (base: unknown) => base,
}))
vi.mock('../src/direct-shell.ts', () => ({}))
vi.mock('../src/session-store.ts', () => ({
  EdgeSessionStoreError: class extends Error {
    constructor(readonly code: string, message: string) { super(message) }
  },
}))
import { DshEdgeInstance } from '../src/instance.ts'
import type { StudioMcpConnectionInput } from '../src/mcp-login.ts'

const input = {
  serverName: 'aikit-studio',
  url: 'https://studio-api.ai-kit.net/mcp/v2',
  accessToken: 'test-token',
  refreshToken: 'test-refresh',
  expiresAt: 2_000_000_000_000,
  tokenEndpoint: 'https://studio-api.ai-kit.net/oauth/token',
  client: { clientId: 'test-client' },
  resource: 'https://studio-api.ai-kit.net/mcp',
}

function instanceWith(sessions: object) {
  return Object.assign(Object.create(DshEdgeInstance.prototype) as object, { sessions }) as unknown as {
    attachStudioMcpConnection(input: StudioMcpConnectionInput): Promise<{ status: string; toolCount: number; lastError?: string }>
  }
}

it('persists the Studio grant, syncs tools, and returns the connector status', async () => {
  const sessions = {
    saveStudioMcpConnection: vi.fn(async () => undefined),
    syncMcpServer: vi.fn(async () => ({ toolCount: 3 })),
    getMcpServers: vi.fn(async () => [{ serverName: 'aikit-studio', status: 'connected', toolCount: 3 }]),
  }
  await expect(instanceWith(sessions).attachStudioMcpConnection(input)).resolves.toEqual({ status: 'connected', toolCount: 3 })
  expect(sessions.saveStudioMcpConnection).toHaveBeenCalledWith(input)
  expect(sessions.syncMcpServer).toHaveBeenCalledWith('aikit-studio')
})

it('reports a failed probe without discarding the saved connector', async () => {
  const sessions = {
    saveStudioMcpConnection: vi.fn(async () => undefined),
    syncMcpServer: vi.fn(async () => { throw new Error('probe failed') }),
    getMcpServers: vi.fn(async () => [{ serverName: 'aikit-studio', status: 'error', toolCount: 0, lastError: 'probe failed' }]),
  }
  await expect(instanceWith(sessions).attachStudioMcpConnection(input)).resolves.toEqual({
    status: 'error', toolCount: 0, lastError: 'probe failed',
  })
})
