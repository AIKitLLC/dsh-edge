import {
  EdgeHttpError,
  readBoundedText,
} from './http.ts'
import { DSH_EDGE_UPGRADE_COMMAND } from './release.ts'

const LOCAL_COOKIE_NAME = 'dsh_edge_owner'
const SECURE_COOKIE_NAME = '__Host-dsh_edge_owner'
const COOKIE_VERSION = 'v1'
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
const MAX_LOGIN_BODY_BYTES = 4_096
const MIN_ACCESS_KEY_BYTES = 32
const MAX_ACCESS_KEY_BYTES = 512
const SESSION_SIGNING_CONTEXT = 'dsh-edge-owner-session\0'
const OWNER_AUTH_CHALLENGE = 'DshEdgeOwner'
const textEncoder = new TextEncoder()

/** Trusted Worker-to-Durable-Object metadata; callers cannot select its value. */
export const OWNER_SESSION_EXPIRY_HEADER = 'x-dsh-edge-owner-session-expires-at'

/** Validated single-owner authentication configuration. */
export interface OwnerAuthConfig {
  accessKey: string
}

/** Claims recovered from a valid owner cookie. */
export interface OwnerSession {
  expiresAt: number
}

/** Fail closed unless the deployment has one suitably strong owner key. */
export function resolveOwnerAuthConfig(accessKey: string | undefined): OwnerAuthConfig {
  const byteLength = accessKey === undefined ? 0 : textEncoder.encode(accessKey).byteLength
  if (accessKey === undefined
    || byteLength < MIN_ACCESS_KEY_BYTES
    || byteLength > MAX_ACCESS_KEY_BYTES
    || accessKey.trim() !== accessKey
    // eslint-disable-next-line no-control-regex -- owner keys must reject ASCII controls.
    || /[\u0000-\u001f\u007f]/u.test(accessKey)) {
    throw new EdgeHttpError(
      503,
      'Owner authentication is not configured safely. Set DSH_EDGE_ACCESS_KEY to a random value of at least 32 bytes.',
    )
  }
  return { accessKey }
}

/** Handle the small login/session/logout surface owned by the Edge adapter. */
export async function handleOwnerAuthRoute(
  request: Request,
  config: OwnerAuthConfig,
): Promise<Response | undefined> {
  const url = new URL(request.url)

  if (request.method === 'GET' && url.pathname === '/login') {
    const mcpError = url.searchParams.get('mcpError')
    let error: string | undefined
    if (mcpError === 'not_admin') {
      error = 'That AI Kit Studio account is not a Studio admin yet. Ask the owner, or use the owner access key below.'
    } else if (mcpError === 'expired') {
      error = 'The AI Kit Studio sign-in link expired or was already used. Try again.'
    } else if (mcpError === 'cancelled') {
      error = 'AI Kit Studio sign-in was cancelled. Try again when you are ready.'
    } else if (mcpError === 'integration') {
      error = 'AI Kit Studio sign-in succeeded, but DSH Cloud could not attach its MCP tools. Try again.'
    } else if (mcpError !== null) {
      error = 'AI Kit Studio sign-in did not finish. Try again, or use the owner access key below.'
    }
    return loginPageResponse(await isOwnerAuthenticated(request, config), error)
  }

  if (request.method === 'GET' && url.pathname === '/api/auth/session') {
    return noStoreJson({ authenticated: await isOwnerAuthenticated(request, config) })
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/login') {
    requireSameOrigin(request)
    const contentType = request.headers.get('content-type') ?? ''
    if (!contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
      throw new EdgeHttpError(415, 'Login requires a form-encoded request.')
    }
    const source = await readBoundedText(
      request,
      MAX_LOGIN_BODY_BYTES,
      `Login requests are limited to ${MAX_LOGIN_BODY_BYTES} bytes.`,
    )
    const candidate = new URLSearchParams(source).get('accessKey') ?? ''
    if (!await accessKeysMatch(candidate, config.accessKey)) {
      return loginPageResponse(false, 'The access key is not valid.', 401)
    }

    const expiresAt = Math.floor(Date.now() / 1_000) + SESSION_TTL_SECONDS
    const cookie = await createSessionCookie(config, expiresAt, url.protocol === 'https:')
    return new Response(null, {
      status: 303,
      headers: {
        'cache-control': 'no-store',
        location: '/',
        'set-cookie': cookie,
      },
    })
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/logout') {
    requireSameOrigin(request)
    return new Response(null, {
      status: 303,
      headers: {
        'cache-control': 'no-store',
        location: '/login',
        'set-cookie': expiredSessionCookie(url.protocol === 'https:'),
      },
    })
  }

  return undefined
}

/** Validate the opaque, signed owner session carried by an HttpOnly cookie. */
export async function isOwnerAuthenticated(
  request: Request,
  config: OwnerAuthConfig,
  nowSeconds = Math.floor(Date.now() / 1_000),
): Promise<boolean> {
  return await resolveOwnerSession(request, config, nowSeconds) !== undefined
}

/** Validate the owner cookie and expose its bounded lifetime to trusted adapters. */
export async function resolveOwnerSession(
  request: Request,
  config: OwnerAuthConfig,
  nowSeconds = Math.floor(Date.now() / 1_000),
): Promise<OwnerSession | undefined> {
  const secure = new URL(request.url).protocol === 'https:'
  const cookies = readCookies(request.headers.get('cookie'), sessionCookieName(secure))
  if (cookies.length === 0) return undefined

  const key = await importSigningKey(config.accessKey)
  for (const cookie of cookies) {
    const parts = cookie.split('.')
    const version = parts[0]
    const expiresSource = parts[1]
    const signatureSource = parts[2]
    if (parts.length !== 3
      || version !== COOKIE_VERSION
      || expiresSource === undefined
      || signatureSource === undefined
      || !/^\d{10}$/u.test(expiresSource)) {
      continue
    }
    const expiresAt = Number(expiresSource)
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowSeconds) continue
    if (expiresAt > nowSeconds + SESSION_TTL_SECONDS) continue

    const signature = decodeBase64Url(signatureSource)
    if (signature === undefined) continue
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      signature,
      textEncoder.encode(`${SESSION_SIGNING_CONTEXT}${expiresSource}`),
    )
    if (valid) return { expiresAt }
  }
  return undefined
}

/** Redirect unauthenticated document requests to the local login shell. */
export function loginRedirect(): Response {
  return new Response(null, {
    status: 302,
    headers: {
      'cache-control': 'no-store',
      location: '/login',
    },
  })
}

/** Return a credential-safe API rejection. */
export function unauthorizedResponse(): Response {
  const response = noStoreJson({ ok: false, error: 'Owner authentication required.' }, 401)
  response.headers.set('www-authenticate', OWNER_AUTH_CHALLENGE)
  return response
}

export async function createSessionCookie(
  config: OwnerAuthConfig,
  expiresAt: number,
  secure: boolean,
): Promise<string> {
  const key = await importSigningKey(config.accessKey)
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    textEncoder.encode(`${SESSION_SIGNING_CONTEXT}${String(expiresAt)}`),
  )
  const value = `${COOKIE_VERSION}.${String(expiresAt)}.${encodeBase64Url(signature)}`
  const expires = new Date(expiresAt * 1_000).toUTCString()
  return `${sessionCookieName(secure)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${String(SESSION_TTL_SECONDS)}; Expires=${expires}${secure ? '; Secure' : ''}`
}

function expiredSessionCookie(secure: boolean): string {
  return `${sessionCookieName(secure)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure ? '; Secure' : ''}`
}

function sessionCookieName(secure: boolean): string {
  return secure ? SECURE_COOKIE_NAME : LOCAL_COOKIE_NAME
}

async function accessKeysMatch(candidate: string, configured: string): Promise<boolean> {
  const candidateBytes = textEncoder.encode(candidate)
  if (candidateBytes.byteLength > MAX_ACCESS_KEY_BYTES) return false
  const [candidateDigest, configuredDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', candidateBytes),
    crypto.subtle.digest('SHA-256', textEncoder.encode(configured)),
  ])
  const left = new Uint8Array(candidateDigest)
  const right = new Uint8Array(configuredDigest)
  let difference = candidateBytes.byteLength < MIN_ACCESS_KEY_BYTES ? 1 : 0
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0)
  }
  return difference === 0
}

async function importSigningKey(accessKey: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(accessKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

function requireSameOrigin(request: Request): void {
  const fetchSite = request.headers.get('sec-fetch-site')
  if (fetchSite === 'same-origin') return
  if (fetchSite !== null) {
    throw new EdgeHttpError(403, 'Cross-origin authentication requests are not allowed.')
  }
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== new URL(request.url).origin) {
    throw new EdgeHttpError(403, 'Cross-origin authentication requests are not allowed.')
  }
}

function readCookies(header: string | null, name: string): string[] {
  if (header === null) return []
  const values: string[] = []
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1 || part.slice(0, separator).trim() !== name) continue
    const value = part.slice(separator + 1).trim()
    if (value.length > 0) values.push(value)
  }
  return values
}

function encodeBase64Url(value: ArrayBuffer): string {
  let binary = ''
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function decodeBase64Url(value: string): ArrayBuffer | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(value)) return undefined
  try {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/')
    const binary = atob(`${base64}${'='.repeat((4 - base64.length % 4) % 4)}`)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes.buffer
  } catch {
    return undefined
  }
}

function loginPageResponse(authenticated: boolean, error?: string, status = 200): Response {
  const body = authenticated ? authenticatedPage() : loginPage(error)
  return new Response(body, {
    status,
    headers: {
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'content-type': 'text/html; charset=utf-8',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  })
}

function noStoreJson(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
    },
  })
}

function loginPage(error?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#090d17">
  <title>Sign in · DSH Cloud · AI Kit Studio</title>
  <style>${pageStyles()}</style>
</head>
<body>
  <main>
    <header>
      <p class="eyebrow"><span class="mark" aria-hidden="true">D</span> AI Kit Studio <span class="divider" aria-hidden="true">/</span> DSH Cloud</p>
      <h1>Welcome back.</h1>
      <p class="lede">Sign in once to open the full DeepSeek Harness Web editor on Cloudflare. This browser stays signed in for 30 days.</p>
    </header>
    ${error === undefined ? '' : `<p class="error" role="alert">${error}</p>`}
    <a class="button" href="/api/auth/mcp/start">Continue with AI Kit Studio</a>
    <p class="hint center">Use your signed-in Studio account — no key to copy.</p>
    <div class="or" role="separator" aria-label="or"><span>or use the owner access key</span></div>
    <form method="post" action="/api/auth/login">
      <label for="access-key">Owner access key</label>
      <input id="access-key" name="accessKey" type="password" autocomplete="current-password" autocapitalize="off" spellcheck="false" enterkeyhint="go" aria-describedby="access-key-help" placeholder="Paste your saved key" required autofocus>
      <p id="access-key-help" class="hint">Use the access key saved when DSH Cloud was set up. This is not your DeepSeek API key — add that inside the editor.</p>
      <button type="submit">Open DSH Cloud</button>
    </form>
    <details class="help">
      <summary>Lost your access key?</summary>
      <p>In your terminal, run <code>${DSH_EDGE_UPGRADE_COMMAND}</code>, then choose <strong>Update and reset the access key</strong>. Your conversations and files are kept.</p>
    </details>
    <footer>
      <a href="https://studio.ai-kit.net/code-mode">Back to AI Kit Studio</a>
      <span>Private owner preview</span>
    </footer>
  </main>
</body>
</html>`
}

function authenticatedPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#090d17">
  <title>Signed in · DSH Cloud · AI Kit Studio</title>
  <style>${pageStyles()}</style>
</head>
<body>
  <main>
    <header>
      <p class="eyebrow"><span class="mark" aria-hidden="true">D</span> AI Kit Studio <span class="divider" aria-hidden="true">/</span> DSH Cloud</p>
      <h1>You're signed in.</h1>
      <p class="lede">This browser is connected to the private DSH Cloud workspace. Your session is kept in a secure HttpOnly cookie for 30 days.</p>
    </header>
    <a class="button" href="/">Open DSH Cloud</a>
    <form method="post" action="/api/auth/logout">
      <button class="secondary" type="submit">Sign out of this browser</button>
    </form>
    <footer>
      <a href="https://studio.ai-kit.net/code-mode">Back to AI Kit Studio</a>
      <span>Private owner preview</span>
    </footer>
  </main>
</body>
</html>`
}

function pageStyles(): string {
  return `
    :root { color-scheme: dark; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    body { min-height: 100vh; margin: 0; padding: 1.5rem; display: grid; place-items: center; color: #edf2ff; background: radial-gradient(60rem 32rem at 50% -8rem, #1c2b55 0%, #10162b 42%, #090d17 78%); }
    main { width: min(30rem, 100%); padding: clamp(1.5rem, 5vw, 2.5rem); border: 1px solid #2b3657; border-radius: 1.25rem; background: #11182b; box-shadow: 0 1px 0 #ffffff10 inset, 0 1.5rem 5rem #0008; }
    header { margin-bottom: 1.5rem; }
    .eyebrow { display: flex; flex-wrap: wrap; align-items: center; gap: .45rem; margin: 0; color: #a9c3ff; font-size: .75rem; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
    .mark { display: inline-grid; place-items: center; width: 1.55rem; height: 1.55rem; border-radius: .45rem; background: linear-gradient(135deg, #8eb4ff, #4d6cff); color: #071022; font-size: .9rem; font-weight: 900; letter-spacing: 0; }
    .divider { color: #66779f; }
    h1 { margin: 1rem 0 .6rem; font-size: clamp(1.7rem, 5vw, 2.05rem); line-height: 1.15; letter-spacing: -.02em; text-wrap: balance; }
    p { color: #b7c0d9; line-height: 1.6; }
    .lede { margin: 0; font-size: .95rem; }
    label { display: block; margin-top: 1.25rem; color: #e9edff; font-size: .9rem; font-weight: 650; }
    input { width: 100%; margin-top: .5rem; padding: .85rem .95rem; border: 1px solid #3a4565; border-radius: .65rem; background: #0b1222; color: #f4f7ff; font: inherit; outline-offset: 2px; }
    input::placeholder { color: #7f8cab; }
    input:focus-visible { border-color: #7da4ff; outline: 2px solid #7da4ff; outline-offset: 2px; }
    .hint { margin: .55rem 0 0; color: #9ca9c6; font-size: .8rem; line-height: 1.5; }
    .center { text-align: center; }
    .or { display: flex; align-items: center; gap: .75rem; margin: 1.15rem 0 -.25rem; color: #7f8cab; font-size: .75rem; }
    .or::before, .or::after { content: ""; flex: 1; height: 1px; background: #273250; }
    button, .button { display: inline-block; width: 100%; margin-top: 1rem; padding: .8rem 1rem; border: 0; border-radius: .65rem; background: linear-gradient(135deg, #8eb4ff, #5a87ff); color: #071022; font: inherit; font-weight: 750; text-align: center; text-decoration: none; cursor: pointer; outline-offset: 2px; }
    button:hover, .button:hover { filter: brightness(1.08); }
    button:focus-visible, .button:focus-visible, a:focus-visible, summary:focus-visible { outline: 2px solid #9dbbff; outline-offset: 2px; }
    .secondary { margin-top: .35rem; background: #222d46; color: #e3e9ff; }
    .error { margin: 0 0 1rem; padding: .75rem .85rem; border: 1px solid #713348; border-radius: .55rem; background: #3a1724; color: #ffd6df; font-size: .9rem; }
    .help { margin-top: 1.3rem; padding-top: 1.15rem; border-top: 1px solid #273250; color: #aab6d1; font-size: .82rem; }
    summary { width: fit-content; color: #b9cef7; cursor: pointer; }
    .help p { margin: .55rem 0 0; font-size: .82rem; }
    footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .5rem 1rem; margin-top: 1.5rem; color: #7785a6; font-size: .76rem; }
    footer a { color: #a9c3ff; text-decoration: underline; text-underline-offset: .16em; }
    code { padding: .1rem .3rem; border-radius: .3rem; background: #0b1222; color: #edf2ff; overflow-wrap: anywhere; }
    @media (prefers-reduced-motion: no-preference) { button, .button, footer a { transition: filter 150ms ease, color 150ms ease; } }
  `
}
