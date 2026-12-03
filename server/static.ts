/**
 * Serves the built single-page app (web/dist) with an index.html fallback for
 * client-side routes. `/api/*`, `/login` and `/term` never reach this module.
 */
import fs from 'fs'
import path from 'path'
import type { IncomingMessage, ServerResponse } from 'http'
import { sendError } from './http'

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

function sendFile(req: IncomingMessage, res: ServerResponse, file: string, cache: string): void {
  const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
  const stat = fs.statSync(file)
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Cache-Control': cache })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  fs.createReadStream(file).pipe(res)
}

export function serveStatic(req: IncomingMessage, res: ServerResponse, rootDir: string): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendError(res, 405, 'method_not_allowed', `Method ${req.method} not allowed`)
    return
  }

  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)
  } catch {
    sendError(res, 400, 'bad_request', 'Malformed URL')
    return
  }
  if (pathname.includes('\0') || pathname.split('/').includes('..')) {
    sendError(res, 400, 'bad_request', 'Invalid path')
    return
  }

  const root = path.resolve(rootDir)
  const indexFile = path.join(root, 'index.html')
  if (!fs.existsSync(indexFile)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('The web UI has not been built. Run `yarn build`, or use `yarn dev`.\n')
    return
  }

  const candidate = path.resolve(root, '.' + pathname)
  if (candidate.startsWith(root + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    // Vite fingerprints everything under /assets/, so those files can be cached forever.
    const cache = pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
    sendFile(req, res, candidate, cache)
    return
  }

  // SPA fallback: unknown paths get the app shell, which handles routing itself.
  sendFile(req, res, indexFile, 'no-cache')
}
