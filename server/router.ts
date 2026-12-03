/**
 * Minimal router with path parameters and per-route auth levels.
 *
 * Every route declares who may call it:
 *   - 'public'   no credential needed
 *   - 'any'      the operator or an authenticated agent
 *   - 'operator' the operator only (the DEFAULT when a route omits `auth`)
 * The router enforces the level BEFORE calling the handler, through the auth hook.
 * Handlers receive the principal; they never parse credentials themselves.
 */
import type { IncomingMessage, ServerResponse } from 'http'
import { HttpError, sendError } from './http'
import type { Authenticator, Principal } from '@lib/auth'
import { isAllowedOrigin } from '@lib/auth'

export type { Principal }

export type AuthLevel = 'public' | 'any' | 'operator'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface RouteContext {
  req: IncomingMessage
  res: ServerResponse
  params: Record<string, string>
  query: URLSearchParams
  principal: Principal | null
}

export interface RouteDef {
  method: HttpMethod
  /** e.g. `/api/agents/:id/wake`. Segments starting with `:` are parameters. */
  path: string
  auth?: AuthLevel
  handler: (ctx: RouteContext) => unknown | Promise<unknown>
}

export type AuthResult = { ok: true; principal: Principal | null } | { ok: false; status: number; code: string; message: string }

/** Decides whether a request may call a route with the given auth level. */
export type AuthHook = (req: IncomingMessage, auth: AuthLevel, route: RouteInfo) => AuthResult | Promise<AuthResult>

/** Allows every request. Only for router unit tests; the server installs `createAuthHook`. */
export const allowAllAuthHook: AuthHook = () => ({ ok: true, principal: null })

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * The real auth hook:
 *   public   → anyone (the principal is still resolved, if any)
 *   any      → operator or agent, else 401
 *   operator → operator only: 401 with no credential, 403 for an agent
 * State-changing requests that carry a browser Origin must come from our own
 * origin (SameSite treats other localhost ports as same-site, so the cookie
 * alone isn't enough). CLI clients send no Origin and are unaffected.
 */
export function createAuthHook(auth: Authenticator, port: () => number, onUnauthenticated?: (req: IncomingMessage, route: RouteInfo) => void): AuthHook {
  return (req, level, route) => {
    const origin = req.headers.origin
    if (origin !== undefined && !SAFE_METHODS.has(req.method ?? 'GET') && !isAllowedOrigin(origin, port())) {
      return { ok: false, status: 403, code: 'bad_origin', message: 'Cross-origin request rejected' }
    }
    const principal = auth.authenticate(req)
    if (level === 'public') return { ok: true, principal }
    if (!principal) {
      onUnauthenticated?.(req, route)
      return { ok: false, status: 401, code: 'unauthorized', message: 'Authentication required' }
    }
    if (level === 'operator' && principal.kind !== 'operator') {
      return { ok: false, status: 403, code: 'forbidden', message: 'Operator only' }
    }
    return { ok: true, principal }
  }
}

interface CompiledRoute {
  method: HttpMethod
  path: string
  auth: AuthLevel
  segments: string[]
  handler: RouteDef['handler']
}

export interface RouteInfo {
  method: HttpMethod
  path: string
  auth: AuthLevel
}

function splitPath(p: string): string[] {
  return p.split('/').filter(Boolean)
}

function matchSegments(pattern: string[], actual: string[]): Record<string, string> | null {
  if (pattern.length !== actual.length) return null
  const params: Record<string, string> = {}
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i]
    if (p.startsWith(':')) {
      try {
        params[p.slice(1)] = decodeURIComponent(actual[i])
      } catch {
        return null
      }
    } else if (p !== actual[i]) {
      return null
    }
  }
  return params
}

export interface Router {
  addRoute(def: RouteDef): void
  setAuthHook(hook: AuthHook): void
  listRoutes(): RouteInfo[]
  /** Handle a request whose path the caller has decided belongs to the router. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>
}

export function createRouter(): Router {
  const routes: CompiledRoute[] = []
  // Deny until the server installs the real hook, so a router that was never
  // wired up fails closed.
  let authHook: AuthHook = () => ({ ok: false, status: 503, code: 'auth_not_configured', message: 'Authentication not configured' })

  return {
    addRoute(def) {
      routes.push({
        method: def.method,
        path: def.path,
        auth: def.auth ?? 'operator',
        segments: splitPath(def.path),
        handler: def.handler,
      })
    },

    setAuthHook(hook) {
      authHook = hook
    },

    listRoutes() {
      return routes.map(({ method, path, auth }) => ({ method, path, auth }))
    },

    async handle(req, res) {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const actual = splitPath(url.pathname)

      let pathMatched = false
      let route: CompiledRoute | undefined
      let params: Record<string, string> = {}
      for (const r of routes) {
        const m = matchSegments(r.segments, actual)
        if (!m) continue
        pathMatched = true
        if (r.method === req.method) {
          route = r
          params = m
          break
        }
      }

      if (!route) {
        if (pathMatched) sendError(res, 405, 'method_not_allowed', `Method ${req.method} not allowed`)
        else sendError(res, 404, 'not_found', 'Not found')
        return
      }

      try {
        const auth = await authHook(req, route.auth, { method: route.method, path: route.path, auth: route.auth })
        if (!auth.ok) {
          sendError(res, auth.status, auth.code, auth.message)
          return
        }
        await route.handler({ req, res, params, query: url.searchParams, principal: auth.principal })
      } catch (err) {
        if (err instanceof HttpError) {
          if (!res.headersSent) sendError(res, err.status, err.code, err.message)
          return
        }
        console.error(`[router] ${req.method} ${url.pathname} failed:`, err)
        if (!res.headersSent) sendError(res, 500, 'internal_error', 'Internal server error')
        else res.end()
      }
    },
  }
}
