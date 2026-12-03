/**
 * SpinFlip server: one Node process serving the API (router), the built web UI
 * (static files) and the terminal WebSocket (`/term`). Binds to 127.0.0.1 only.
 *
 * Run directly: `tsx server/index.ts` (settings come from lib/config.ts).
 * Tests call `startServer({ port: 0 })` and `close()` the result.
 */
import http from 'http'
import { pathToFileURL } from 'url'
import { getConfig, setBoundPort } from '@lib/config'
import { createRouter, createAuthHook, type Router } from './router'
import { sendError } from './http'
import { serveStatic } from './static'
import { createTerminalServer } from './terminal'
import { registerAuthRoutes } from './routes/auth'
import { registerAgentRoutes } from './routes/agents'
import { registerTeamRoutes } from './routes/teams'
import { registerWhoamiRoutes } from './routes/whoami'
import { registerStatusRoutes } from './routes/status'
import { registerAvatarRoutes } from './routes/avatars'
import { registerBrowseRoutes } from './routes/browse'
import { registerLifecycleRoutes } from './routes/lifecycle'
import { registerMessageRoutes } from './routes/messages'
import { registerScheduleRoutes } from './routes/schedules'
import { registerSettingsRoutes } from './routes/settings'
import { registerMemoryRoutes } from './routes/memory'
import { ensureOperatorKey, loginUrl } from '@lib/operator-auth'
import { createAuthenticator, isAllowedHost } from '@lib/auth'
import { auditAuthFail } from '@lib/audit'
import { reconcileOnce, startReconciler, type Reconciler } from '@lib/reconciler'
import { resetNotifications } from '@lib/notify'
import { startScheduler, stopScheduler } from '@lib/scheduler'

export interface StartServerOptions {
  port?: number
  /** Extra routes, registered after the built-in ones (used by tests). */
  configureRouter?: (router: Router) => void
}

export interface RunningServer {
  url: string
  port: number
  router: Router
  close(): Promise<void>
}

function registerRoutes(router: Router, operatorKey: string): void {
  registerAuthRoutes(router, operatorKey)
  registerAgentRoutes(router)
  registerTeamRoutes(router)
  registerWhoamiRoutes(router)
  registerStatusRoutes(router)
  registerAvatarRoutes(router)
  registerBrowseRoutes(router)
  registerLifecycleRoutes(router)
  registerMessageRoutes(router)
  registerScheduleRoutes(router)
  registerSettingsRoutes(router)
  registerMemoryRoutes(router)
}

function isRouterPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/') || pathname === '/login'
}

export async function startServer(opts: StartServerOptions = {}): Promise<RunningServer> {
  const config = getConfig()
  const operatorKey = ensureOperatorKey()
  const authenticator = createAuthenticator(operatorKey)
  let boundPort = 0
  const router = createRouter()
  router.setAuthHook(
    createAuthHook(
      authenticator,
      () => boundPort,
      (req, route) => {
        // No credentials are recorded: route, method, path and remote address only.
        auditAuthFail(`${route.method} ${route.path}`, {
          method: req.method,
          path: new URL(req.url ?? '/', 'http://localhost').pathname,
          remote: req.socket.remoteAddress,
        })
      },
    ),
  )
  registerRoutes(router, operatorKey)
  opts.configureRouter?.(router)
  const terminal = createTerminalServer({ auth: authenticator, port: () => boundPort })

  const server = http.createServer((req, res) => {
    // DNS-rebinding defence, before anything else (static files included).
    if (!isAllowedHost(req.headers.host, boundPort)) {
      sendError(res, 421, 'misdirected_request', 'Unexpected Host header')
      return
    }
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    if (isRouterPath(pathname)) {
      void router.handle(req, res)
    } else {
      serveStatic(req, res, config.webDist)
    }
  })

  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    if (pathname === '/term') terminal.handleUpgrade(req, socket, head)
    else socket.destroy()
  })

  const port = opts.port ?? config.port
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, config.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  boundPort = typeof address === 'object' && address ? address.port : port
  setBoundPort(boundPort)

  // Sessions that survived a restart have no token: the first pass marks them orphaned.
  await reconcileOnce().catch((err) => console.error('[reconciler] startup pass failed:', err))
  const reconciler: Reconciler = startReconciler()
  // After the first reconcile, so runs see real agent states. Its first pass catches up missed runs.
  startScheduler()

  let closed = false
  return {
    url: `http://${config.host}:${boundPort}`,
    port: boundPort,
    router,
    close() {
      if (closed) return Promise.resolve()
      closed = true
      reconciler.stop()
      stopScheduler()
      resetNotifications()
      terminal.close() // kill PTYs first; tmux sessions keep running
      setBoundPort(null)
      return new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

async function main(): Promise<void> {
  const running = await startServer()
  console.log(`SpinFlip listening on ${running.url}`)
  if (process.env.SPINFLIP_HIDE_LOGIN_URL === '1') {
    // Running as a service: stdout goes to the journal, which outlives this process.
    ensureOperatorKey()
    console.log('To log in, run `yarn login-url` in the SpinFlip directory and open the URL it prints.')
  } else {
    // Printed only here, to the server's own console. Treat it like a password.
    console.log(`Open ${loginUrl(running.url, ensureOperatorKey())} to log in.`)
  }

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down...`)
    const force = setTimeout(() => process.exit(1), 5000)
    force.unref()
    running.close().then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Failed to start SpinFlip:', err)
    process.exit(1)
  })
}
