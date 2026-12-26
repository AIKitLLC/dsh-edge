/**
 * AI Kit Studio MCP OAuth login for the single owner of DSH Cloud.
 *
 * The MCP token is used only for one identity confirmation call
 * (`get_me_studio_access`) during the callback and is never stored or logged.
 * Pending PKCE state lives in an HMAC-signed, HttpOnly, SameSite=Lax cookie
 * scoped to this origin; the Studio authorization server owns the consent UI.
 */
import {
  createSessionCookie,
  SESSION_TTL_SECONDS,
  type OwnerAuthConfig,
} from './auth.ts'
import { callTool } from './edge-mcp-client.ts'
import {
  buildAuthorizationUrl,
  discoverEndpoints,
  exchangeCode,
  registerClient,
  type OAuthClient,
  type OAuthTokens,
} from './edge-mcp-oauth.ts'

export const STUDIO_MCP_DISCOVERY_URL = 'https://studio-api.ai-kit.net/mcp'
export const STUDIO_MCP_API_URL = 'https://studio-api.ai-kit.net/mcp/v2'
export const STUDIO_MCP_SERVER_NAME = 'aikit-studio'
export const STUDIO_MCP_LOGIN_PATH = '/api/auth/mcp/start'
export const STUDIO_MCP_CALLBACK_PATH = '/api/auth/mcp/callback'

const PENDING_COOKIE_NAME = 'dsh_edge_mcp_login'
const SECURE_PENDING_COOKIE_NAME = '__Host-dsh_edge_mcp_login'
const PENDING_TTL_SECONDS = 10 * 60
const PENDING_SIGNING_CONTEXT = 'dsh-edge-studio-mcp-login\0'
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

interface PendingStudioLogin {
  state: string
  codeVerifier: string
  redirectUri: string
  resource: string
  tokenEndpoint: string
  client: OAuthClient
  expiresAt: number
}

/** A signed, short-lived pending-login blob carried in the owner's browser. */
export interface SealedPendingLogin {
  value: string
  expiresAt: number
}

/** The Studio MCP grant and endpoint metadata handed to the owner Durable Object. */
export interface StudioMcpConnectionInput {
  serverName: string
  url: string
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  tokenEndpoint: string
  client: OAuthClient
  resource: string
}

export type PersistStudioMcpConnection = (
  connection: StudioMcpConnectionInput,
) => Promise<{ status?: string; toolCount?: number; lastError?: string } | void>

export async function handleMcpLoginRoute(
  request: Request,
  config: OwnerAuthConfig,
  persistStudioConnection?: PersistStudioMcpConnection,
): Promise<Response | undefined> {
  const url = new URL(request.url)
  if (url.pathname !== STUDIO_MCP_LOGIN_PATH && url.pathname !== STUDIO_MCP_CALLBACK_PATH) {
    return undefined
  }
  if (request.method !== 'GET') {
    return new Response(null, { status: 405, headers: { allow: 'GET' } })
  }
  try {
    return url.pathname === STUDIO_MCP_LOGIN_PATH
      ? await beginStudioMcpLogin(request, config)
      : await finishStudioMcpLogin(request, config, persistStudioConnection)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn('dsh-edge: AI Kit Studio MCP login failed:', message.slice(0, 300))
    return loginFailureResponse(url, 'failed', url.pathname === STUDIO_MCP_CALLBACK_PATH)
  }
}

async function beginStudioMcpLogin(request: Request, config: OwnerAuthConfig): Promise<Response> {
  const url = new URL(request.url)
  const redirectUri = `${url.origin}${STUDIO_MCP_CALLBACK_PATH}`
  const endpoints = await discoverEndpoints(STUDIO_MCP_DISCOVERY_URL)
  if (endpoints.registration === undefined) {
    throw new Error('AI Kit Studio does not advertise dynamic client registration')
  }
  const client = await registerClient(
    endpoints.registration,
    redirectUri,
    'AI Kit Studio DSH Cloud',
  )
  const { authorizationUrl, pendingFlow } = await buildAuthorizationUrl(
    endpoints,
    client,
    redirectUri,
    'aikit-studio',
    STUDIO_MCP_DISCOVERY_URL,
  )
  const pending: PendingStudioLogin = {
    state: pendingFlow.state,
    codeVerifier: pendingFlow.codeVerifier,
    redirectUri,
    resource: STUDIO_MCP_DISCOVERY_URL,
    tokenEndpoint: endpoints.token,
    client,
    expiresAt: Math.floor(Date.now() / 1_000) + PENDING_TTL_SECONDS,
  }
  const sealed = await sealPendingLogin(pending, config.accessKey)
  const response = new Response(null, {
    status: 303,
    headers: {
      'cache-control': 'no-store',
      location: authorizationUrl,
      'set-cookie': pendingCookie(sealed.value, url.protocol === 'https:', true),
    },
  })
  return response
}

async function finishStudioMcpLogin(
  request: Request,
  config: OwnerAuthConfig,
  persistStudioConnection?: PersistStudioMcpConnection,
): Promise<Response> {
  const url = new URL(request.url)
  const secure = url.protocol === 'https:'
  const pendingValue = readCookie(request.headers.get('cookie'), pendingCookieName(secure))
  let sealed: PendingStudioLogin | undefined
  if (pendingValue !== undefined) {
    try {
      sealed = await unsealPendingLogin(pendingValue, config.accessKey)
    } catch {
      sealed = undefined
    }
  }
  if (url.searchParams.has('error')) {
    console.warn('dsh-edge: AI Kit Studio MCP login returned an OAuth error:', url.searchParams.get('error')?.slice(0, 80) ?? 'unknown')
    return loginFailureResponse(url, url.searchParams.get('error') === 'access_denied' ? 'cancelled' : 'failed', true)
  }
  const state = url.searchParams.get('state')
  const code = url.searchParams.get('code')
  if (sealed === undefined) {
    console.warn('dsh-edge: AI Kit Studio MCP login has no valid pending cookie:', pendingValue === undefined ? 'missing' : 'invalid-or-expired')
    return loginFailureResponse(url, 'expired', true)
  }
  if (state === null || code === null || sealed.state !== state) {
    console.warn('dsh-edge: AI Kit Studio MCP login callback state mismatch', {
      hasState: state !== null,
      hasCode: code !== null,
      stateMatches: state === sealed.state,
    })
    return loginFailureResponse(url, 'expired', true)
  }

  let tokens: OAuthTokens
  try {
    tokens = await exchangeCode(
      sealed.tokenEndpoint,
      sealed.client,
      code,
      sealed.codeVerifier,
      sealed.redirectUri,
      sealed.resource,
    )
  } catch (error) {
    console.warn('dsh-edge: AI Kit Studio MCP token exchange failed:', error instanceof Error ? error.message.slice(0, 200) : 'unknown')
    return loginFailureResponse(url, 'exchange', true)
  }
  let studioAdmin: boolean
  try {
    studioAdmin = await confirmStudioAdmin(tokens.accessToken)
  } catch (error) {
    console.warn('dsh-edge: AI Kit Studio MCP identity check failed:', error instanceof Error ? error.message.slice(0, 200) : 'unknown')
    return loginFailureResponse(url, 'identity', true)
  }
  if (!studioAdmin) {
    return loginFailureResponse(url, 'not_admin', true)
  }

  if (persistStudioConnection !== undefined) {
    let connection: Awaited<ReturnType<PersistStudioMcpConnection>>
    try {
      connection = await persistStudioConnection({
        serverName: STUDIO_MCP_SERVER_NAME,
        url: STUDIO_MCP_API_URL,
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
        ...(tokens.expiresAt === undefined ? {} : { expiresAt: tokens.expiresAt }),
        tokenEndpoint: sealed.tokenEndpoint,
        client: sealed.client,
        resource: sealed.resource,
      })
    } catch (error) {
      console.warn('dsh-edge: AI Kit Studio MCP connection setup failed:', error instanceof Error ? error.message.slice(0, 200) : 'unknown')
      return loginFailureResponse(url, 'integration', true)
    }
    if (connection !== undefined && connection.status !== undefined && connection.status !== 'connected') {
      console.warn('dsh-edge: AI Kit Studio MCP saved but not connected:', {
        status: connection.status,
        toolCount: connection.toolCount ?? 0,
        lastError: connection.lastError?.slice(0, 200),
      })
    } else if (connection !== undefined) {
      console.log('dsh-edge: AI Kit Studio MCP connected:', {
        status: connection.status ?? 'connected',
        toolCount: connection.toolCount ?? 0,
      })
    }
  }

  const expiresAt = Math.floor(Date.now() / 1_000) + SESSION_TTL_SECONDS
  const ownerCookie = await createSessionCookie(config, expiresAt, secure)
  const headers = new Headers({
    'cache-control': 'no-store',
    location: '/',
    'set-cookie': ownerCookie,
  })
  headers.append('set-cookie', clearPendingCookie(secure))
  return new Response(null, { status: 303, headers })
}

/** Ask Studio for the caller's access flags through the MCP token. */
async function confirmStudioAdmin(accessToken: string): Promise<boolean> {
  const result = await callTool(
    STUDIO_MCP_API_URL,
    'studio_execute',
    { tool: 'get_me_studio_access', arguments: {} },
    { type: 'bearer', token: accessToken },
  )
  if (result.isError === true) throw new Error('Studio MCP identity call was rejected')
  const direct = findStudioAdminFlag(result.structuredContent)
  if (direct !== undefined) return direct
  for (const block of result.content) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const flag = findStudioAdminFlag(JSON.parse(block.text) as unknown)
      if (flag !== undefined) return flag
    } catch {
      // A human-readable content block may still carry a JSON snippet; fall through to the text scan.
    }
    const match = /"studioAdmin"\s*:\s*(true|false)/u.exec(block.text)
    if (match !== null) return match[1] === 'true'
  }
  throw new Error('Studio MCP identity response did not include a studioAdmin flag')
}

function findStudioAdminFlag(value: unknown, depth = 0): boolean | undefined {
  if (depth > 4 || value === null) return undefined
  if (isRecord(value)) {
    if (typeof value.studioAdmin === 'boolean') return value.studioAdmin
    for (const key of ['data', 'result', 'structuredContent']) {
      const nested = findStudioAdminFlag(value[key], depth + 1)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

function loginFailureResponse(
  url: URL,
  reason: 'failed' | 'not_admin' | 'expired' | 'cancelled' | 'exchange' | 'identity' | 'integration',
  clearPending: boolean,
): Response {
  const headers = new Headers({
    'cache-control': 'no-store',
    location: `/login?mcpError=${reason}`,
  })
  if (clearPending) {
    const secure = url.protocol === 'https:'
    headers.append('set-cookie', clearPendingCookie(secure))
  }
  return new Response(null, { status: 303, headers })
}

async function sealPendingLogin(pending: PendingStudioLogin, accessKey: string): Promise<SealedPendingLogin> {
  const payload = encodeBase64Url(textEncoder.encode(JSON.stringify(pending)))
  const signed = `${String(pending.expiresAt)}.${payload}`
  const signature = await signPending(signed, accessKey)
  return { value: `${signed}.${signature}`, expiresAt: pending.expiresAt }
}

async function unsealPendingLogin(value: string, accessKey: string): Promise<PendingStudioLogin | undefined> {
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] === undefined || parts[1] === undefined || parts[2] === undefined) {
    return undefined
  }
  const expiresAt = Number(parts[0])
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1_000)) return undefined
  if (expiresAt > Math.floor(Date.now() / 1_000) + PENDING_TTL_SECONDS + 60) return undefined
  const key = await importPendingKey(accessKey)
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    decodeBase64Url(parts[2]).buffer,
    textEncoder.encode(`${PENDING_SIGNING_CONTEXT}${parts[0]}.${parts[1]}`),
  )
  if (!valid) return undefined
  try {
    const parsed = JSON.parse(textDecoder.decode(decodeBase64Url(parts[1]))) as unknown
    if (!isRecord(parsed)
      || typeof parsed.state !== 'string'
      || typeof parsed.codeVerifier !== 'string'
      || typeof parsed.redirectUri !== 'string'
      || typeof parsed.resource !== 'string'
      || typeof parsed.tokenEndpoint !== 'string'
      || typeof parsed.expiresAt !== 'number'
      || !isRecord(parsed.client)
      || typeof parsed.client.clientId !== 'string'
      || (parsed.client.clientSecret !== undefined && typeof parsed.client.clientSecret !== 'string')) {
      return undefined
    }
    return parsed as unknown as PendingStudioLogin
  } catch {
    return undefined
  }
}

async function signPending(signed: string, accessKey: string): Promise<string> {
  const key = await importPendingKey(accessKey)
  const signature = await crypto.subtle.sign('HMAC', key, textEncoder.encode(`${PENDING_SIGNING_CONTEXT}${signed}`))
  return encodeBase64Url(new Uint8Array(signature))
}

async function importPendingKey(accessKey: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', textEncoder.encode(accessKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

function pendingCookieName(secure: boolean): string {
  return secure ? SECURE_PENDING_COOKIE_NAME : PENDING_COOKIE_NAME
}

function pendingCookie(value: string, secure: boolean, set: boolean): string {
  return `${pendingCookieName(secure)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${set ? String(PENDING_TTL_SECONDS) : '0'}${secure ? '; Secure' : ''}${set ? '' : '; Expires=Thu, 01 Jan 1970 00:00:00 GMT'}`
}

function clearPendingCookie(secure: boolean): string {
  return pendingCookie('', secure, false)
}

function readCookie(header: string | null, name: string): string | undefined {
  if (header === null) return undefined
  let found: string | undefined
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1 || part.slice(0, separator).trim() !== name) continue
    const value = part.slice(separator + 1).trim()
    if (value !== '') found = value
  }
  return found
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = ''
  for (const byte of value) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/')
  const binary = atob(`${base64}${'='.repeat((4 - base64.length % 4) % 4)}`)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export { sealPendingLogin, unsealPendingLogin, confirmStudioAdmin }
export type { PendingStudioLogin }
