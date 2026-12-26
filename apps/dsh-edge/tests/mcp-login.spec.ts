import { describe, expect, it } from 'vitest'
import { resolveOwnerAuthConfig } from '../src/auth.ts'
import {
  handleMcpLoginRoute,
  sealPendingLogin,
  unsealPendingLogin,
  type PendingStudioLogin,
} from '../src/mcp-login.ts'

const ACCESS_KEY = 'owner-test-access-key-32-bytes-long'
const config = resolveOwnerAuthConfig(ACCESS_KEY)

function pending(overrides: Partial<PendingStudioLogin> = {}): PendingStudioLogin {
  return {
    state: 'state-value',
    codeVerifier: 'verifier-value',
    redirectUri: 'https://edge.example/api/auth/mcp/callback',
    resource: 'https://studio-api.ai-kit.net/mcp',
    tokenEndpoint: 'https://studio-api.ai-kit.net/oauth/token',
    client: { clientId: 'client-id' },
    expiresAt: Math.floor(Date.now() / 1_000) + 600,
    ...overrides,
  }
}

describe('AI Kit Studio MCP login', () => {
  it('round-trips a pending PKCE login in an HMAC-sealed value', async () => {
    const original = pending()
    const sealed = await sealPendingLogin(original, ACCESS_KEY)
    await expect(unsealPendingLogin(sealed.value, ACCESS_KEY)).resolves.toEqual(original)
  })

  it('rejects tampering, another key and expired pending state', async () => {
    const sealed = await sealPendingLogin(pending(), ACCESS_KEY)
    const tampered = `${sealed.value.slice(0, -1)}${sealed.value.endsWith('a') ? 'b' : 'a'}`
    await expect(unsealPendingLogin(tampered, ACCESS_KEY)).resolves.toBeUndefined()
    await expect(unsealPendingLogin(sealed.value, 'another-owner-key-that-is-32-bytes')).resolves.toBeUndefined()
    const expired = await sealPendingLogin(pending({ expiresAt: Math.floor(Date.now() / 1_000) - 1 }), ACCESS_KEY)
    await expect(unsealPendingLogin(expired.value, ACCESS_KEY)).resolves.toBeUndefined()
  })

  it('refuses a callback with no pending state and clears any stale pending cookie', async () => {
    const response = await handleMcpLoginRoute(new Request('https://edge.example/api/auth/mcp/callback?code=c&state=s'), config)
    expect(response?.status).toBe(303)
    expect(response?.headers.get('location')).toBe('/login?mcpError=expired')
    expect(response?.headers.get('set-cookie')).toContain('dsh_edge_mcp_login=')
    expect(response?.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('does not handle the password login route', async () => {
    await expect(handleMcpLoginRoute(new Request('https://edge.example/api/auth/login'), config)).resolves.toBeUndefined()
  })
})
