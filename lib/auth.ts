/**
 * Request authentication, in one place.
 *
 * - `Authorization: Bearer <token>` → an agent, if the token is live. Any
 *   Authorization header that doesn't resolve fails, with NO fallback to the
 *   cookie, so a bad agent credential can never be upgraded to operator.
 * - Otherwise the `sf_op` cookie → the operator.
 * - Otherwise nobody.
 *
 * Also the DNS-rebinding and cross-site guards: the Host header must be the
 * server's own loopback address, and a browser Origin must be ours.
 */
import type { IncomingMessage } from 'http'
import { resolveToken } from '@lib/tokens'
import { OPERATOR_COOKIE, operatorCookieValue, safeEqual } from '@lib/operator-auth'

export type Principal = { kind: 'operator' } | { kind: 'agent'; agentId: string; sessionId: string }

export interface Authenticator {
  authenticate(req: IncomingMessage): Principal | null
}

function cookieValue(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return null
}

export function createAuthenticator(operatorKey: string): Authenticator {
  const expectedCookie = operatorCookieValue(operatorKey)
  return {
    authenticate(req) {
      const authz = req.headers.authorization
      if (authz !== undefined) {
        const m = /^Bearer ([A-Za-z0-9_-]{1,512})$/.exec(authz.trim())
        const id = m ? resolveToken(m[1]) : null
        return id ? { kind: 'agent', agentId: id.agentId, sessionId: id.sessionId } : null
      }
      const cookie = cookieValue(req, OPERATOR_COOKIE)
      if (cookie && safeEqual(cookie, expectedCookie)) return { kind: 'operator' }
      return null
    },
  }
}

/** The address a principal's messages are stamped with: `human`, or the agent's name. */
export function principalAddress(p: Principal, agentNameById: (id: string) => string | undefined): string | null {
  if (p.kind === 'operator') return 'human'
  return agentNameById(p.agentId) ?? null
}

/** DNS-rebinding defence: only our own loopback Host is accepted. */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

const DEV_ORIGINS = ['http://127.0.0.1:5173', 'http://localhost:5173']

/** Browser origins allowed to talk to the server (plus the Vite dev server outside production). */
export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return false
  if (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`) return true
  return process.env.NODE_ENV !== 'production' && DEV_ORIGINS.includes(origin)
}
