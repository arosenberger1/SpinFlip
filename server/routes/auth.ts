/**
 * GET /login?key=… (public): exchange the operator key for the `sf_op` cookie.
 */
import type { Router } from '../router'
import { OPERATOR_COOKIE, operatorCookieValue, safeEqual } from '@lib/operator-auth'
import { audit, auditAuthFail } from '@lib/audit'

const ONE_YEAR_SECONDS = 31_536_000

export function registerAuthRoutes(router: Router, operatorKey: string): void {
  const cookie = operatorCookieValue(operatorKey)

  router.addRoute({
    method: 'GET',
    path: '/login',
    auth: 'public',
    handler: ({ req, res, query }) => {
      const given = query.get('key') ?? ''
      // The key travels in the URL: keep it out of caches and Referer headers.
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      if (!given || !safeEqual(given, operatorKey)) {
        auditAuthFail('GET /login', { method: 'GET', path: '/login', remote: req.socket.remoteAddress })
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Invalid login key. Run `yarn login-url` on the server to get the current login URL.\n')
        return
      }
      audit('login', 'human', { detail: { remote: req.socket.remoteAddress } })
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': `${OPERATOR_COOKIE}=${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ONE_YEAR_SECONDS}`,
      })
      res.end()
    },
  })
}
