/**
 * GET /api/browse?path=<dir>[&hidden=1] (operator): subdirectories of `path`,
 * for the working-directory picker. Real paths only:
 * anything that resolves outside the user's home directory is refused (403),
 * symlinks included.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Router } from '../router'
import { sendError, sendJson } from '../http'
import type { BrowseResponse } from '@shared/types'

const SKIP = new Set(['node_modules', '__pycache__'])
const SHORTCUTS = [
  { name: 'source', subpath: 'source', icon: 'code' },
  { name: 'src', subpath: 'src', icon: 'code' },
  { name: 'repos', subpath: 'repos', icon: 'git-branch' },
  { name: 'Projects', subpath: 'Projects', icon: 'code' },
  { name: 'Documents', subpath: 'Documents', icon: 'file-text' },
  { name: 'Desktop', subpath: 'Desktop', icon: 'monitor' },
]

function isInside(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

export function registerBrowseRoutes(router: Router): void {
  router.addRoute({
    method: 'GET',
    path: '/api/browse',
    auth: 'operator',
    handler: ({ res, query }) => {
      const home = fs.realpathSync(os.homedir())
      const requested = query.get('path') || home
      if (!path.isAbsolute(requested)) return sendError(res, 400, 'invalid_field', 'path must be absolute')
      let real: string
      try {
        real = fs.realpathSync(requested)
      } catch {
        // Don't reveal whether a path outside home exists.
        if (!isInside(path.resolve(requested), home)) return sendError(res, 403, 'access_denied', 'Path is outside your home directory')
        return sendError(res, 404, 'not_found', 'No such directory')
      }
      if (!isInside(real, home)) return sendError(res, 403, 'access_denied', 'Path is outside your home directory')
      if (!fs.statSync(real).isDirectory()) return sendError(res, 400, 'invalid_field', 'Not a directory')

      const showHidden = query.get('hidden') === '1'
      let dirents: fs.Dirent[]
      try {
        dirents = fs.readdirSync(real, { withFileTypes: true })
      } catch {
        return sendError(res, 403, 'access_denied', 'Directory is not readable')
      }
      const entries = dirents
        .filter((d) => d.isDirectory() && !SKIP.has(d.name) && d.name !== '.git' && (showHidden || !d.name.startsWith('.')))
        .map((d) => ({ name: d.name, path: path.join(real, d.name) }))
        .sort((a, b) => a.name.localeCompare(b.name))
      const shortcuts =
        real === home
          ? SHORTCUTS.filter((s) => fs.existsSync(path.join(home, s.subpath))).map((s) => ({ name: s.name, path: path.join(home, s.subpath), icon: s.icon }))
          : []
      const body: BrowseResponse = { path: real, homeDir: home, parent: real === home ? null : path.dirname(real), entries, shortcuts }
      sendJson(res, 200, body)
    },
  })
}
