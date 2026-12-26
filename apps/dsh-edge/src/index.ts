// First: platform fetch semantics every upstream provider relies on.
import './fetch-redirect-error.ts'
import { getWorkspace } from '@cloudflare/computer'
import type { EdgeShellResult } from './agent.ts'
import {
  handleOwnerAuthRoute,
  loginRedirect,
  OWNER_SESSION_EXPIRY_HEADER,
  resolveOwnerAuthConfig,
  resolveOwnerSession,
  unauthorizedResponse,
} from './auth.ts'
import { handleMcpLoginRoute } from './mcp-login.ts'
import {
  EdgeHttpError,
  MAX_WORKSPACE_EXEC_BODY_BYTES,
  corsHeaders,
  discardUnreadRequestBody,
  errorResponse,
  jsonResponse,
  instanceRequestBodyLimit,
  readBoundedBody,
  readBoundedText,
  readJsonObject,
} from './http.ts'
import { EDGE_MAX_FILE_ATTACHMENT_BYTES, FILE_UPLOAD_PATH } from './edge-file-attachments.ts'
import type { EdgeEnv } from './instance.ts'
import { resolveEdgeDeploymentHealth } from './deployment.ts'
import {
  MAX_TEXT_FILE_BYTES,
  readBoundedWorkspaceFile,
  requireCommand,
  requireWorkspacePath,
  resolveEdgeCommandTimeoutPolicy,
} from './workspace.ts'

// The optional isolated shell reaches the owning Durable Object through these entrypoints.
export { WorkspaceProxy, WorkspaceServiceProxy } from '@cloudflare/computer'
export { DshEdgeInstance } from './instance.ts'

type Env = EdgeEnv

const OWNER_INSTANCE = 'owner'

export default {
  async fetch(request, env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      })
    }

    try {
      const url = new URL(request.url)
      const auth = resolveOwnerAuthConfig(env.DSH_EDGE_ACCESS_KEY)
      if (request.method === 'GET' && url.pathname === '/api/health') {
        return jsonResponse(resolveEdgeDeploymentHealth(env))
      }

      // OAuth callback from Auth Server redirect — must bypass owner auth
      // because the popup window doesn't carry the owner cookie.
      if (request.method === 'GET' && url.pathname === '/api/mcp/oauth/callback') {
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        if (typeof code === 'string' && typeof state === 'string') {
          try {
            const stub = env.DSH_EDGE_INSTANCE.getByName(OWNER_INSTANCE)
            const completeRes = await stub.fetch(new Request('https://dsh-edge.internal/api/mcp/oauth/complete', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ code, state }),
            }))
            const result = await completeRes.json() as { serverName?: string; toolCount?: number; error?: string }
            if (completeRes.ok) {
              const serverName = result.serverName ?? 'MCP server'
              const toolCount = result.toolCount ?? 0
              return oauthResultPage(true, serverName, toolCount)
            }
            return oauthResultPage(false, undefined, undefined, result.error)
          } catch (error) {
            return oauthResultPage(false, undefined, undefined, error instanceof Error ? error.message : undefined)
          }
        }
      }

      const authResponse = await handleOwnerAuthRoute(request, auth)
      if (authResponse !== undefined) return authResponse

      const mcpLoginResponse = await handleMcpLoginRoute(request, auth, async connection => {
        const stub = env.DSH_EDGE_INSTANCE.getByName(OWNER_INSTANCE)
        return await stub.attachStudioMcpConnection(connection)
      })
      if (mcpLoginResponse !== undefined) return mcpLoginResponse

      const ownerSession = await resolveOwnerSession(request, auth)
      if (url.pathname === '/') {
        if (ownerSession === undefined) return loginRedirect()
        return await env.ASSETS.fetch(request)
      }
      if (ownerSession === undefined) return unauthorizedResponse()

      rejectCrossOriginAuthenticatedRequest(request, url)
      rejectLegacyInstanceSelector(request, url)
      const instanceStub = env.DSH_EDGE_INSTANCE.getByName(OWNER_INSTANCE)
      if (request.method === 'GET' && url.pathname === '/api/studio/orgs') {
        try {
          return jsonResponse(await instanceStub.listStudioOrganizations())
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio organizations.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/projects') {
        try {
          return jsonResponse(await instanceStub.listStudioProjects())
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio projects.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/schedules') {
        try {
          const pending = instanceStub.listStudioSchedules() as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio automations.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/schedules/create') {
        try {
          const body = await readJsonObject(request, 32_000)
          if (typeof body.title !== 'string' || typeof body.prompt !== 'string') {
            return jsonResponse({ error: 'title and prompt are required.' }, 400)
          }
          const pending = instanceStub.createStudioSchedule({
            title: body.title, prompt: body.prompt,
            ...(typeof body.frequency === 'string' ? { frequency: body.frequency } : {}),
            ...(typeof body.executeAt === 'string' ? { executeAt: body.executeAt } : {}),
            ...(typeof body.timeUtc === 'string' ? { timeUtc: body.timeUtc } : {}),
            ...(typeof body.dayOfWeek === 'number' ? { dayOfWeek: body.dayOfWeek } : {}),
            ...(typeof body.dayOfMonth === 'number' ? { dayOfMonth: body.dayOfMonth } : {}),
            ...(typeof body.monthOfYear === 'number' ? { monthOfYear: body.monthOfYear } : {}),
          }) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not create Studio automation.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/schedules/update') {
        try {
          const body = await readJsonObject(request, 32_000)
          if (typeof body.id !== 'number' || !Number.isSafeInteger(body.id) || body.id <= 0) return jsonResponse({ error: 'A positive automation id is required.' }, 400)
          if (body.title !== undefined && typeof body.title !== 'string') return jsonResponse({ error: 'title must be a string.' }, 400)
          if (body.prompt !== undefined && typeof body.prompt !== 'string') return jsonResponse({ error: 'prompt must be a string.' }, 400)
          if (body.isActive !== undefined && typeof body.isActive !== 'boolean') return jsonResponse({ error: 'isActive must be a boolean.' }, 400)
          const pending = instanceStub.updateStudioSchedule(body.id, {
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
            ...(typeof body.isActive === 'boolean' ? { isActive: body.isActive } : {}),
          }) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not update Studio automation.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/schedules/test') {
        try {
          const body = await readJsonObject(request, 32_000)
          if (typeof body.id !== 'number' || !Number.isSafeInteger(body.id) || body.id <= 0) return jsonResponse({ error: 'A positive automation id is required.' }, 400)
          const pending = instanceStub.testStudioSchedule(body.id) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not test Studio automation.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/schedules/history') {
        const id = Number(url.searchParams.get('id'))
        if (!Number.isSafeInteger(id) || id <= 0) return jsonResponse({ error: 'A positive automation id is required.' }, 400)
        try {
          const pending = instanceStub.listStudioScheduleHistory(id) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio automation history.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/work-items') {
        const project = url.searchParams.get('project')
        if (project === null || project === '') return jsonResponse({ error: 'project is required.' }, 400)
        try {
          const pending = instanceStub.listStudioWorkItems(project) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio work items.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/work-items/messages') {
        const id = url.searchParams.get('id')
        if (id === null || id === '') return jsonResponse({ error: 'id is required.' }, 400)
        try {
          const pending = instanceStub.getStudioWorkItemMessages(id) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio work item messages.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/tools/search') {
        const query = url.searchParams.get('q')
        if (query === null || query === '') return jsonResponse({ error: 'q is required.' }, 400)
        try {
          const pending = instanceStub.searchStudioOperations(query) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not search Studio operations.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/chat-message') {
        try {
          const body = await readJsonObject(request, 32_000)
          if (typeof body.sessionId !== 'string' || body.sessionId === '' || typeof body.content !== 'string') {
            return jsonResponse({ error: 'sessionId and content are required.' }, 400)
          }
          const pending = instanceStub.sendStudioChatMessage(body.sessionId, body.content) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not send Studio chat message.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/create-chat') {
        try {
          const body = await readJsonObject(request, 32_000)
          if (typeof body.projectId !== 'string' || typeof body.title !== 'string') {
            return jsonResponse({ error: 'projectId and title are required.' }, 400)
          }
          const pending = instanceStub.createStudioProjectChat(body.projectId, body.title) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not create Studio chat.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/new-chat') {
        try {
          const body = await readJsonObject(request, 32_000)
          if (typeof body.projectId !== 'string' || typeof body.title !== 'string') {
            return jsonResponse({ error: 'projectId and title are required.' }, 400)
          }
          if (body.agentId !== undefined && typeof body.agentId !== 'string') return jsonResponse({ error: 'agentId must be a string.' }, 400)
          const pending = instanceStub.startStudioChat(body.projectId, body.title, body.personal === true, typeof body.agentId === 'string' ? body.agentId : undefined) as Promise<{ sessionId: string; studioSessionId: string }>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not start Studio chat.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/chat-sync') {
        try {
          const body = await readJsonObject(request, 32_000)
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return jsonResponse({ error: 'sessionId is required.' }, 400)
          const pending = instanceStub.syncStudioChatReply(body.sessionId) as Promise<{ synced: number; total: number; pending: boolean }>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not sync Studio chat reply.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/messages') {
        const sessionId = url.searchParams.get('sessionId')
        if (sessionId === null || sessionId === '') return jsonResponse({ error: 'sessionId is required.' }, 400)
        try {
          const pending = instanceStub.listStudioChatMessages(sessionId) as Promise<{ messages: unknown[] }>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio chat messages.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/chat-edit') {
        try {
          const body = await readJsonObject(request, 64_000)
          if (typeof body.sessionId !== 'string' || typeof body.messageId !== 'string' || typeof body.content !== 'string') {
            return jsonResponse({ error: 'sessionId, messageId and content are required.' }, 400)
          }
          const mode = body.mode === 'replace' ? 'replace' : 'branch'
          const pending = instanceStub.editStudioChatMessage(body.sessionId, body.messageId, body.content, mode) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not edit Studio chat message.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/archive-session') {
        try {
          const body = await readJsonObject(request, 32_000)
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return jsonResponse({ error: 'sessionId is required.' }, 400)
          const pending = instanceStub.archiveStudioSession(body.sessionId) as Promise<{ studioArchived: boolean; dshArchived: boolean }>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not archive Studio session.' }, 502)
        }
      }
      const studioChatsRoute = /^\/api\/studio\/projects\/([A-Za-z0-9_-]{1,80})\/chats$/u.exec(url.pathname)
      if (request.method === 'GET' && studioChatsRoute !== null) {
        try {
          return jsonResponse(await instanceStub.listStudioProjectChats(studioChatsRoute[1]!))
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio chats.' }, 502)
        }
      }
      const studioReposRoute = /^\/api\/studio\/projects\/([A-Za-z0-9_-]{1,80})\/repositories$/u.exec(url.pathname)
      if (request.method === 'GET' && studioReposRoute !== null) {
        try {
          const repositories = instanceStub.listStudioProjectRepositories(studioReposRoute[1]!) as Promise<Record<string, unknown>>
          return jsonResponse(await repositories)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio project repositories.' }, 502)
        }
      }
      const studioAgentsRoute = /^\/api\/studio\/projects\/([A-Za-z0-9_-]{1,80})\/agents$/u.exec(url.pathname)
      if (request.method === 'GET' && studioAgentsRoute !== null) {
        try {
          const pending = instanceStub.listStudioProjectAgents(studioAgentsRoute[1]!) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio agents.' }, 502)
        }
      }
      if (request.method === 'GET' && (url.pathname === '/api/studio/github/tree' || url.pathname === '/api/studio/github/file')) {
        const projectId = url.searchParams.get('projectId')
        const owner = url.searchParams.get('owner')
        const repo = url.searchParams.get('repo')
        const path = url.searchParams.get('path') ?? ''
        const ref = url.searchParams.get('ref') ?? undefined
        if (projectId === null || projectId === '' || owner === null || owner === '' || repo === null || repo === '') {
          return jsonResponse({ error: 'projectId, owner and repo are required.' }, 400)
        }
        if (url.pathname === '/api/studio/github/file' && path === '') {
          return jsonResponse({ error: 'path is required for a repository file.' }, 400)
        }
        try {
          const pending = (url.pathname === '/api/studio/github/tree'
            ? instanceStub.listStudioGitHubRepositoryTree(projectId, owner, repo, path, ref)
            : instanceStub.readStudioGitHubRepositoryFile(projectId, owner, repo, path, ref)) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not read linked GitHub repository.' }, 502)
        }
      }
      if (request.method === 'GET' && (url.pathname === '/api/studio/github/pulls' || url.pathname === '/api/studio/github/pull-files')) {
        const projectId = url.searchParams.get('projectId')
        const owner = url.searchParams.get('owner')
        const repo = url.searchParams.get('repo')
        if (projectId === null || projectId === '' || owner === null || owner === '' || repo === null || repo === '') {
          return jsonResponse({ error: 'projectId, owner and repo are required.' }, 400)
        }
        try {
          if (url.pathname === '/api/studio/github/pull-files') {
            const number = Number(url.searchParams.get('number'))
            if (!Number.isSafeInteger(number) || number <= 0) return jsonResponse({ error: 'A positive pull request number is required.' }, 400)
            const pending = instanceStub.listStudioGitHubRepositoryPullFiles(projectId, owner, repo, number) as Promise<Record<string, unknown>>
            return jsonResponse(await pending)
          }
          const requestedState = url.searchParams.get('state') ?? 'open'
          if (requestedState !== 'open' && requestedState !== 'closed' && requestedState !== 'all') {
            return jsonResponse({ error: 'state must be open, closed or all.' }, 400)
          }
          const pending = instanceStub.listStudioGitHubRepositoryPulls(projectId, owner, repo, requestedState) as Promise<Record<string, unknown>>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not read linked GitHub pull requests.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/github/access') {
        const projectId = url.searchParams.get('projectId')
        const owner = url.searchParams.get('owner')
        const repo = url.searchParams.get('repo')
        if (projectId === null || projectId === '' || owner === null || owner === '' || repo === null || repo === '') {
          return jsonResponse({ error: 'projectId, owner and repo are required.' }, 400)
        }
        try {
          const pending = instanceStub.probeStudioGitHubReadAccess(projectId, owner, repo) as Promise<{ ok: boolean; status: number; defaultBranch?: string }>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not verify linked GitHub repository access.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/github/pull-request') {
        try {
          const body = await readJsonObject(request, 2_000_000)
          const stringFields = ['projectId', 'owner', 'repo', 'path', 'content', 'title'] as const
          if (stringFields.some(field => typeof body[field] !== 'string' || body[field] === '')) {
            return jsonResponse({ error: 'projectId, owner, repo, path, content and title are required.' }, 400)
          }
          if (body.body !== undefined && typeof body.body !== 'string') return jsonResponse({ error: 'body must be a string.' }, 400)
          const pending = instanceStub.createStudioGitHubPullRequest({
            projectPublicId: body.projectId as string,
            owner: body.owner as string,
            repo: body.repo as string,
            path: body.path as string,
            content: body.content as string,
            title: body.title as string,
            ...(typeof body.body === 'string' ? { body: body.body } : {}),
          }) as Promise<{ number: number; url: string; branch: string }>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not create linked GitHub pull request.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/github/close-pr') {
        try {
          const body = await readJsonObject(request, 32_000)
          if (typeof body.projectId !== 'string' || typeof body.owner !== 'string' || typeof body.repo !== 'string'
            || typeof body.number !== 'number' || typeof body.branch !== 'string') {
            return jsonResponse({ error: 'projectId, owner, repo, number and branch are required.' }, 400)
          }
          const pending = instanceStub.closeStudioGitHubPullRequest(body.projectId, body.owner, body.repo, body.number, body.branch) as Promise<{ closed: boolean; branchDeleted: boolean }>
          return jsonResponse(await pending)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not close GitHub pull request.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/session-status') {
        const sessionId = url.searchParams.get('sessionId')
        if (sessionId === null || sessionId === '') return jsonResponse({ error: 'sessionId is required.' }, 400)
        try {
          return jsonResponse(await instanceStub.getStudioSessionStatus(sessionId))
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not load Studio session status.' }, 502)
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/studio/unloaded-sessions') {
        try {
          return jsonResponse({ sessionIds: await instanceStub.listUnloadedStudioSessions() })
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not list unloaded Studio sessions.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/hydrate-session') {
        try {
          const body = await readJsonObject(request, 4_096)
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return jsonResponse({ error: 'sessionId is required.' }, 400)
          return jsonResponse(await instanceStub.hydrateStudioSession(body.sessionId))
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not hydrate Studio session.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/sync-page') {
        try {
          const body = await readJsonObject(request, 4_096)
          if (typeof body.projectPublicId !== 'string' || !Number.isSafeInteger(body.page)) {
            return jsonResponse({ error: 'projectPublicId and page are required.' }, 400)
          }
          return jsonResponse(await instanceStub.syncStudioChatPage(body.projectPublicId, body.page as number))
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not sync Studio chat page.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/resolve-agent') {
        try {
          const body = await readJsonObject(request, 4_096)
          if (typeof body.agentIdentifier !== 'string') return jsonResponse({ error: 'agentIdentifier is required.' }, 400)
          return jsonResponse(await instanceStub.resolveStudioAgentSession(body.agentIdentifier))
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not resolve Studio chat session.' }, 502)
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/studio/select-org') {
        try {
          const body = await readJsonObject(request, 4_096)
          const organizationId = body.organizationId
          if (typeof organizationId !== 'number' || !Number.isSafeInteger(organizationId) || organizationId <= 0) {
            return jsonResponse({ error: 'organizationId must be a positive integer.' }, 400)
          }
          return jsonResponse({ ok: true, ...(await instanceStub.selectStudioOrganization(organizationId)) })
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : 'Could not switch Studio organization.' }, 502)
        }
      }
      if (isInstanceApiPath(url.pathname)) {
        const response = url.pathname === FILE_UPLOAD_PATH
          ? await forwardUpload(instanceStub, request, ownerSession.expiresAt)
          : await instanceStub.fetch(await requestForInstance(request, ownerSession.expiresAt))
        if (response.webSocket !== null) return response
        const headers = new Headers(response.headers)
        for (const [name, value] of Object.entries(corsHeaders())) headers.set(name, value)
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      }
      using workspace = await getWorkspace(
        instanceStub as unknown as Parameters<typeof getWorkspace>[0],
      )

      if (url.pathname === '/api/workspace/file') {
        const path = resolveWorkspacePath(url)
        if (request.method === 'GET') {
          const contents = await readBoundedWorkspaceFile(workspace.fs, path)
          return new Response(contents, {
            headers: {
              ...corsHeaders(),
              'content-type': 'text/plain; charset=utf-8',
            },
          })
        }
        if (request.method === 'PUT') {
          const contents = await readBoundedText(
            request,
            MAX_TEXT_FILE_BYTES,
            'Text files are limited to 1 MiB in the Edge API.',
          )
          await workspace.fs.mkdir(parentDirectory(path), { recursive: true })
          await workspace.fs.writeFile(path, contents)
          return jsonResponse({ ok: true, path })
        }
        if (request.method === 'DELETE') {
          await workspace.fs.rm(path, { recursive: false })
          return jsonResponse({ ok: true, path })
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/workspace/exec') {
        const body = await readJsonObject(request, MAX_WORKSPACE_EXEC_BODY_BYTES)
        const command = requireCommand(body.command)
        const cwd = requireWorkspacePath(body.cwd ?? '/workspace')
        // Validate the deployment policy here so a misconfiguration surfaces as
        // this route's error; the Durable Object owns execution and activity.
        resolveEdgeCommandTimeoutPolicy(
          env.DSH_EDGE_DEFAULT_COMMAND_TIMEOUT_MS,
          env.DSH_EDGE_MAX_COMMAND_TIMEOUT_MS,
        )
        if (body.linux !== undefined && typeof body.linux !== 'boolean') {
          throw new EdgeHttpError(400, 'linux must be a boolean.')
        }
        const result = await env.DSH_EDGE_INSTANCE.getByName(OWNER_INSTANCE)
          .runWorkspaceCommand(command, cwd, body.linux === true)
        return jsonResponse({
          executionId: result.executionId,
          status: result.status,
          timedOut: result.timedOut,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          outputTruncated: result.outputTruncated,
          ...result.runtime === undefined ? {} : { runtime: result.runtime },
          ...result.queuedMs === undefined ? {} : { queuedMs: result.queuedMs },
          ...result.retriedFromLight === true ? { retriedFromLight: true } : {},
          ...result.lightShellMiss === true ? { lightShellMiss: true } : {},
          // Additive: which stream shows only its tail, and where the rest went.
          ...result.stdoutTruncated === true ? { stdoutTruncated: true } : {},
          ...result.stderrTruncated === true ? { stderrTruncated: true } : {},
          ...result.stdoutSpillPath === undefined ? {} : { stdoutSpillPath: result.stdoutSpillPath },
          ...result.stderrSpillPath === undefined ? {} : { stderrSpillPath: result.stderrSpillPath },
          ...result.stdoutSpillPartial === true ? { stdoutSpillPartial: true } : {},
          ...result.stderrSpillPartial === true ? { stderrSpillPartial: true } : {},
          ...result.stdoutSpillPending === true ? { stdoutSpillPending: true } : {},
          ...result.stderrSpillPending === true ? { stderrSpillPending: true } : {},
          ...result.stoppedAtLightLimit === true ? { stoppedAtLightLimit: true } : {},
        } satisfies EdgeShellResult)
      }

      throw new EdgeHttpError(404, 'Route not found.')
    } catch (error) {
      await discardUnreadRequestBody(request)
      return errorResponse(error)
    }
  },
} satisfies ExportedHandler<Env>

function rejectLegacyInstanceSelector(request: Request, url: URL): void {
  if (request.headers.has('x-dsh-edge-instance') || url.searchParams.has('instance')) {
    throw new EdgeHttpError(400, 'This deployment has one owner workspace; instance selectors are not supported.')
  }
}

function rejectCrossOriginAuthenticatedRequest(request: Request, url: URL): void {
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== url.origin) {
    throw new EdgeHttpError(403, 'Cross-origin authenticated requests are not allowed.')
  }
}

function resolveWorkspacePath(url: URL): string {
  return requireWorkspacePath(url.searchParams.get('path'))
}

function forwardedHeaders(request: Request, ownerSessionExpiresAt: number): Headers {
  const headers = new Headers(request.headers)
  headers.delete('cookie')
  headers.delete('authorization')
  headers.delete('x-dsh-edge-instance')
  headers.set(OWNER_SESSION_EXPIRY_HEADER, String(ownerSessionExpiresAt))
  return headers
}

async function requestForInstance(request: Request, ownerSessionExpiresAt: number): Promise<Request> {
  const headers = forwardedHeaders(request, ownerSessionExpiresAt)
  if (request.body === null) return new Request(request, { headers })
  const maxBytes = instanceRequestBodyLimit(new URL(request.url).pathname)
  const body = await readBoundedBody(
    request,
    maxBytes,
    `Session request bodies are limited to ${maxBytes} bytes.`,
  )
  return new Request(request.url, {
    method: request.method,
    headers,
    body,
  })
}

/**
 * A file upload streams through to the Durable Object, whose attachment store
 * counts the bytes and stops at the file limit; buffering it here would hold
 * the whole file in Worker memory. The Durable Object reads the whole body
 * before it answers, refusals included.
 */
async function forwardUpload(
  instance: DurableObjectStub,
  request: Request,
  ownerSessionExpiresAt: number,
): Promise<Response> {
  // A declared length lets an oversized upload be refused before any byte is
  // stored: the workspace VFS keeps every chunk it has written, even of a file
  // later deleted, so a refusal midway would leave bytes behind for good. The
  // Web client sends files as Blobs, which always declare their length.
  const declared = request.headers.get('content-length')
  const refusal = request.method === 'POST' && (declared === null || !/^\d+$/u.test(declared))
    ? new EdgeHttpError(411, 'File uploads must declare their content-length.')
    : declared !== null && Number(declared) > EDGE_MAX_FILE_ATTACHMENT_BYTES
      ? new EdgeHttpError(413, `Files are limited to ${String(EDGE_MAX_FILE_ATTACHMENT_BYTES / 1024 / 1024)} MiB on this Edge instance.`)
      : undefined
  if (refusal !== undefined) {
    // Answer after the client has sent its body: a response while it is still
    // arriving drops the connection. Nothing is kept, and platform request
    // limits bound what is read.
    if (request.body !== null) {
      const reader = request.body.getReader()
      try {
        while (!(await reader.read()).done) { /* discard */ }
      } catch { /* the client went away */ }
    }
    throw refusal
  }
  const headers = forwardedHeaders(request, ownerSessionExpiresAt)
  return await instance.fetch(new Request(request.url, { method: request.method, headers, body: request.body }))
}

function isInstanceApiPath(pathname: string): boolean {
  return pathname.startsWith('/api/')
    && pathname !== '/api/health'
    && pathname !== '/api/workspace/file'
    && pathname !== '/api/workspace/exec'
}

function parentDirectory(path: string): string {
  const separator = path.lastIndexOf('/')
  return separator <= 0 ? '/' : path.slice(0, separator)
}

function escapeHtml(s: string): string {
  return s.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;')
}

function oauthResultPage(ok: boolean, serverName?: string, toolCount?: number, errorMsg?: string): Response {
  const esc = escapeHtml
  if (ok) {
    const name = esc(serverName ?? 'MCP server')
    const tools = toolCount !== undefined && toolCount > 0 ? `<p>${String(toolCount)} tools discovered.</p>` : ''
    const postMsg = JSON.stringify({ type: 'mcp-oauth-complete', serverName: serverName ?? 'MCP server', toolCount: toolCount ?? 0 }).replace(/</gu, '\\u003c')
    return new Response(
      `<!doctype html><html><head><title>Connected</title></head><body style="font-family:system-ui;text-align:center;padding:60px"><h2>Connected to ${name}</h2>${tools}<p>You can close this window.</p><script>window.opener?.postMessage(${postMsg},'*');window.opener?.focus();setTimeout(()=>window.close(),1500)</script></body></html>`,
      { headers: { 'content-type': 'text/html' } },
    )
  }
  const msg = esc(errorMsg ?? 'Unknown error')
  return new Response(
    `<!doctype html><html><head><title>Error</title></head><body style="font-family:system-ui;text-align:center;padding:60px"><h2>Connection failed</h2><p>${msg}</p></body></html>`,
    { status: 400, headers: { 'content-type': 'text/html' } },
  )
}
