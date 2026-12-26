/**
 * Head-of-document script the Edge injects into the assembled Web shell.
 *
 * Three concerns share one parser-blocking script so all apply before any
 * upstream client plugin evaluates:
 *
 * 1. Host ownership. Upstream `dsh-client-connection` treats the page as a
 *    trusted local client only when its hostname is loopback or when the
 *    embedding shell declares `globalThis.__DSH_TRANSPORT__.ownsHost`. The
 *    loopback tier gates host-persisted settings (plugin configuration cards,
 *    the settings document editor) and native path affordances. An Edge
 *    deployment always runs on a remote origin, but its only browser visitor
 *    is the cookie-authenticated single owner, so the shell declares
 *    ownership instead of letting the hostname heuristic classify the owner
 *    as an untrusted remote viewer. `fetch` and `openStream` stay unset so the
 *    default web carrier is used.
 * 2. Owner access baseline. Upstream `dsh-api-remote-access` answers every
 *    `useAccess()` check false until the page holds an access snapshot, and its
 *    Host injects the owner's into the index document. The Edge serves the shell
 *    as a static asset, and its only visitor is the cookie-authenticated owner
 *    (the Durable Object refuses everyone else), so the shell declares the owner
 *    baseline; without it the Web client hides every action it gates.
 * 3. Model onboarding. The API-key onboarding dialog is explicit rather than
 *    automatic: the owner can inspect the workspace first and chooses when to
 *    open Select model / Settings -> Models. The provider setup remains
 *    available through those controls.
 * 4. Owner-session guard. An owner-authentication 401 on a same-origin API
 *    call sends the shell to `/login` instead of leaving a dead session.
 */

/** The inline script body, without `<script>` tags. */
export const WEB_SHELL_HEAD_SCRIPT = `(() => {
  const transport = globalThis.__DSH_TRANSPORT__
  globalThis.__DSH_TRANSPORT__ = { ...(transport ?? {}), ownsHost: true }
  globalThis.__DSH_REMOTE_ACCESS__ = { type: 'baseline', owner: true }
  globalThis.__DSH_MODELS_ONBOARDING__ = { credentialOnboarding: false }
  if (typeof document !== 'undefined' && document.head) {
    const style = document.createElement('style')
    style.id = 'dsh-edge-light-render'
    style.textContent = "[role='treeitem'][class*='sessionRow']{content-visibility:auto;contain-intrinsic-size:auto 34px}[data-chat-turn]:not([hidden]),[data-testid*='turn'],[class*='turnContainer'],[class*='messageItem']{content-visibility:auto;contain-intrinsic-size:auto 120px}[data-step-process]:not([hidden]){content-visibility:auto;contain-intrinsic-size:auto 48px}"
    style.textContent += '[data-slot="sidebar"] > div:has([data-studio-switcher]){position:relative!important;padding-top:154px!important}[data-slot="sidebar"] > div:has([data-studio-switcher]) .hHd-Xa_logoRow{height:0!important;min-height:0!important;padding:0!important;margin:0!important;overflow:visible!important}[data-slot="sidebar"] > div:has([data-studio-switcher]) .hHd-Xa_logoRow .hHd-Xa_brand{display:none!important}[data-slot="sidebar"] .hHd-Xa_logoRow .hHd-Xa_toggle{position:absolute;top:14px;right:12px;z-index:25}[data-slot="sidebar"] > div:has([data-studio-switcher]) .hHd-Xa_panelList{display:none!important}[data-studio-switcher="true"]{position:absolute!important;top:8px!important;left:8px!important;right:8px!important;z-index:20!important;margin:0!important;padding:10px!important;background:var(--dsw-background-primary,#fff)!important;border:1px solid var(--dsw-border-tertiary,#e5e5e5)!important;border-radius:10px!important;box-shadow:0 2px 8px rgba(0,0,0,.05)!important}.pXSMma_headline{display:none!important}'
    document.head.appendChild(style)
  }
  if (typeof document !== 'undefined') {
    try {
      const titleDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'title')
      if (titleDescriptor && titleDescriptor.get && titleDescriptor.set) {
        Object.defineProperty(document, 'title', {
          configurable: true,
          get() { return titleDescriptor.get.call(document) },
          set(value) {
            titleDescriptor.set.call(document, String(value).replaceAll('DeepSeek Harness', 'AI Kit Studio'))
          },
        })
        document.addEventListener('DOMContentLoaded', () => {
          document.title = titleDescriptor.get.call(document)
        })
      }
    } catch (error) {}
  }
  const originalFetch = window.fetch.bind(window)
  let redirecting = false
  window.fetch = async (...args) => {
    const input = args[0]
    const href = input instanceof Request ? input.url : String(input)
    const target = new URL(href, window.location.href)
    const response = await originalFetch(...args)
    if (!redirecting
      && response.status === 401
      && response.headers.get('www-authenticate') === 'DshEdgeOwner'
      && target.origin === window.location.origin
      && target.pathname.startsWith('/api/')) {
      redirecting = true
      window.location.replace('/login')
    }
    return response
  }
  const startSelectedStudioAgentChat = () => {
    const selected = globalThis.__DSH_STUDIO_NEW_CHAT_AGENT__
    if (!selected || !selected.agentId || !selected.projectId) return false
    if (globalThis.__DSH_STUDIO_NEW_CHAT_BUSY__) return true
    globalThis.__DSH_STUDIO_NEW_CHAT_BUSY__ = true
    window.fetch('/api/studio/new-chat', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: selected.projectId,
        title: 'Chat with ' + selected.agentName,
        personal: false,
        agentId: selected.agentId,
      }),
    }).then(async response => {
      const payload = await response.json().catch(() => ({}))
      if (!response.ok || typeof payload.sessionId !== 'string') {
        throw new Error(payload.error || 'Could not create Studio chat.')
      }
      window.location.href = '/?session=' + encodeURIComponent(payload.sessionId)
    }).catch(error => {
      globalThis.__DSH_STUDIO_NEW_CHAT_BUSY__ = false
      window.alert(error instanceof Error ? error.message : 'Could not create Studio chat.')
    })
    return true
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('click', event => {
      const target = event.target instanceof Element ? event.target.closest('button[aria-label]') : null
      if (target === null) return
      const label = target.getAttribute('aria-label') || ''
      if (!/^new session/i.test(label)) return
      if (!startSelectedStudioAgentChat()) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }, true)
  }
})()`

/** Regex the standalone verifier uses to prove the assembled shell declares host ownership. */
export const OWNER_HOST_DECLARATION = /globalThis\.__DSH_TRANSPORT__ = \{ \.\.\.\(transport \?\? \{\}\), ownsHost: true \}/u

/** Regex the standalone verifier uses to prove the assembled shell declares the owner's access baseline. */
export const OWNER_ACCESS_DECLARATION = /globalThis\.__DSH_REMOTE_ACCESS__ = \{ type: 'baseline', owner: true \}/u

/** Regex the standalone verifier uses to prove automatic credential onboarding is opt-in. */
export const MODELS_ONBOARDING_DECLARATION = /globalThis\.__DSH_MODELS_ONBOARDING__ = \{ credentialOnboarding: false \}/u

/**
 * Inject the head script at the top of `<head>` (or before everything when the
 * document has no head tag).
 * @param {string} html - the assembled index document.
 * @returns {string} the document with the script injected.
 */
export function injectOwnerSessionGuard(html) {
  const script = `<script>${WEB_SHELL_HEAD_SCRIPT}</script>`
  const head = html.indexOf('<head>')
  return head === -1
    ? `${script}${html}`
    : `${html.slice(0, head + 6)}${script}${html.slice(head + 6)}`
}

/**
 * Move the document's `<meta charset>` to the start of `<head>`. A browser
 * reads the encoding declaration only from the first 1024 bytes, and the boot
 * injections that precede it are far longer; Workers Static Assets serves the
 * shell as `text/html` without a charset, so a late declaration leaves the
 * page (and every classic plugin script it loads) decoded as Windows-1252,
 * which shows each non-ASCII character as mojibake ("·" as "Â·").
 * @param {string} html - the assembled index document.
 * @returns {string} the document with its charset declaration first in `<head>`.
 */
export function hoistCharsetMeta(html) {
  const meta = /<meta\s+charset=["']?[\w-]+["']?\s*\/?>/iu.exec(html)
  if (meta === null) throw new Error('The assembled Web shell has no <meta charset> declaration.')
  const without = `${html.slice(0, meta.index)}${html.slice(meta.index + meta[0].length)}`
  const head = /<head(?:\s[^>]*)?>/iu.exec(without)
  if (head === null) throw new Error('The assembled Web shell has no <head> element.')
  const at = head.index + head[0].length
  return `${without.slice(0, at)}${meta[0]}${without.slice(at)}`
}
