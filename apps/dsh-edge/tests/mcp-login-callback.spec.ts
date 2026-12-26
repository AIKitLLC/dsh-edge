import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  exchangeCode: vi.fn(),
  callTool: vi.fn(),
  discoverEndpoints: vi.fn(),
  registerClient: vi.fn(),
  buildAuthorizationUrl: vi.fn(),
}))
vi.mock('../src/edge-mcp-oauth.ts', () => ({
  exchangeCode: mocks.exchangeCode,
  discoverEndpoints: mocks.discoverEndpoints,
  registerClient: mocks.registerClient,
  buildAuthorizationUrl: mocks.buildAuthorizationUrl,
}))
vi.mock('../src/edge-mcp-client.ts', () => ({ callTool: mocks.callTool }))

import { resolveOwnerAuthConfig } from '../src/auth.ts'
import {
  handleMcpLoginRoute,
  sealPendingLogin,
  STUDIO_MCP_API_URL,
  STUDIO_MCP_SERVER_NAME,
  type PendingStudioLogin,
  type StudioMcpConnectionInput,
} from '../src/mcp-login.ts'

const config = resolveOwnerAuthConfig('owner-test-access-key-32-bytes-long')

describe('AI Kit Studio MCP login callback', () => {
  it('exchanges the code, checks admin via studio_execute and saves the connector before signing in', async () => {
    mocks.exchangeCode.mockResolvedValue({ accessToken: 'studio-access', refreshToken: 'studio-refresh', expiresAt: 2_000_000_000_000, tokenType: 'Bearer' })
    mocks.callTool.mockResolvedValue({ isError: false, content: [{ type: 'text', text: JSON.stringify({ studioAdmin: true }) }] })
    const pending: PendingStudioLogin = {
      state: 'state-ok', codeVerifier: 'verifier', redirectUri: 'https://edge.example/api/auth/mcp/callback',
      resource: 'https://studio-api.ai-kit.net/mcp', tokenEndpoint: 'https://studio-api.ai-kit.net/oauth/token',
      client: { clientId: 'client-id' }, expiresAt: Math.floor(Date.now() / 1_000) + 300,
    }
    const sealed = await sealPendingLogin(pending, config.accessKey)
    const saved: StudioMcpConnectionInput[] = []
    const response = await handleMcpLoginRoute(new Request('https://edge.example/api/auth/mcp/callback?code=code-ok&state=state-ok', {
      headers: { cookie: `__Host-dsh_edge_mcp_login=${sealed.value}` },
    }), config, async input => { saved.push(input); return { status: 'connected', toolCount: 3 } })

    expect(response?.status).toBe(303)
    expect(response?.headers.get('location')).toBe('/')
    expect(response?.headers.get('set-cookie')).toContain('__Host-dsh_edge_owner=')
    expect(mocks.exchangeCode).toHaveBeenCalledOnce()
    expect(mocks.callTool).toHaveBeenCalledWith(
      STUDIO_MCP_API_URL,
      'studio_execute',
      { tool: 'get_me_studio_access', arguments: {} },
      { type: 'bearer', token: 'studio-access' },
    )
    expect(saved).toEqual([{
      serverName: STUDIO_MCP_SERVER_NAME,
      url: STUDIO_MCP_API_URL,
      accessToken: 'studio-access',
      refreshToken: 'studio-refresh',
      expiresAt: 2_000_000_000_000,
      tokenEndpoint: 'https://studio-api.ai-kit.net/oauth/token',
      client: { clientId: 'client-id' },
      resource: 'https://studio-api.ai-kit.net/mcp',
    }])
  })

  it('fails closed with integration error when saving the connector throws', async () => {
    mocks.exchangeCode.mockResolvedValue({ accessToken: 'studio-access', tokenType: 'Bearer' })
    mocks.callTool.mockResolvedValue({ isError: false, content: [{ type: 'text', text: '{"studioAdmin":true}' }] })
    const pending: PendingStudioLogin = {
      state: 'state-err', codeVerifier: 'verifier', redirectUri: 'https://edge.example/api/auth/mcp/callback',
      resource: 'https://studio-api.ai-kit.net/mcp', tokenEndpoint: 'https://studio-api.ai-kit.net/oauth/token',
      client: { clientId: 'client-id' }, expiresAt: Math.floor(Date.now() / 1_000) + 300,
    }
    const sealed = await sealPendingLogin(pending, config.accessKey)
    const response = await handleMcpLoginRoute(new Request('https://edge.example/api/auth/mcp/callback?code=code-ok&state=state-err', {
      headers: { cookie: `__Host-dsh_edge_mcp_login=${sealed.value}` },
    }), config, async () => { throw new Error('DO unavailable') })
    expect(response?.status).toBe(303)
    expect(response?.headers.get('location')).toBe('/login?mcpError=integration')
    expect(response?.headers.get('set-cookie')).not.toContain('__Host-dsh_edge_owner=')
  })
})
