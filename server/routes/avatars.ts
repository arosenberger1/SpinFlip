/**
 * Agent avatars: the raw request body is the image.
 * PNG, JPEG or WebP, at most 2 MB, and the magic bytes must match the declared
 * type. Stored as $SPINFLIP_HOME/avatars/<agentId>.<ext>.
 */
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import type { Router } from '../router'
import { readRaw, sendError, sendJson, sendResult } from '../http'
import { getAgent, setAgentAvatarFile } from '@lib/agents'
import { getConfig } from '@lib/config'

export const MAX_AVATAR_BYTES = 2 * 1024 * 1024

const TYPES = {
  'image/png': { ext: 'png', matches: (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', matches: (b: Buffer) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/webp': { ext: 'webp', matches: (b: Buffer) => b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
} as const
type AvatarType = keyof typeof TYPES

const EXT_TO_TYPE: Record<string, AvatarType> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }

function removeAvatarFiles(agentId: string): void {
  const dir = getConfig().avatarsDir
  for (const ext of Object.keys(EXT_TO_TYPE)) fs.rmSync(path.join(dir, `${agentId}.${ext}`), { force: true })
}

export function registerAvatarRoutes(router: Router): void {
  router.addRoute({
    method: 'PUT',
    path: '/api/agents/:id/avatar',
    auth: 'operator',
    handler: async ({ req, res, params }) => {
      const agent = getAgent(params.id)
      if (!agent) return sendError(res, 404, 'not_found', `Agent '${params.id}' not found`)
      const declared = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (!(declared in TYPES)) {
        return sendError(res, 415, 'unsupported_media_type', 'Content-Type must be image/png, image/jpeg or image/webp')
      }
      const kind = TYPES[declared as AvatarType]
      const body = await readRaw(req, MAX_AVATAR_BYTES)
      if (!kind.matches(body)) return sendError(res, 400, 'invalid_image', `The file is not a valid ${declared} image`)

      const dir = getConfig().avatarsDir
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = `${agent.id}.${kind.ext}`
      const tmp = path.join(dir, `.${file}.${crypto.randomBytes(4).toString('hex')}.tmp`)
      fs.writeFileSync(tmp, body, { mode: 0o600 })
      removeAvatarFiles(agent.id)
      fs.renameSync(tmp, path.join(dir, file))
      sendResult(res, await setAgentAvatarFile(agent.id, file))
    },
  })

  router.addRoute({
    method: 'GET',
    path: '/api/agents/:id/avatar',
    auth: 'any',
    handler: ({ res, params }) => {
      const agent = getAgent(params.id)
      const file = agent?.avatarFile ? path.basename(agent.avatarFile) : null
      const type = file ? EXT_TO_TYPE[path.extname(file).slice(1)] : undefined
      const full = file ? path.join(getConfig().avatarsDir, file) : ''
      if (!file || !type || !fs.existsSync(full)) return sendError(res, 404, 'not_found', 'No avatar')
      const data = fs.readFileSync(full)
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      })
      res.end(data)
    },
  })

  router.addRoute({
    method: 'DELETE',
    path: '/api/agents/:id/avatar',
    auth: 'operator',
    handler: async ({ res, params }) => {
      const agent = getAgent(params.id)
      if (!agent) return sendError(res, 404, 'not_found', `Agent '${params.id}' not found`)
      removeAvatarFiles(agent.id)
      const r = await setAgentAvatarFile(agent.id, null)
      if (r.status >= 400) return sendResult(res, r)
      sendJson(res, 200, { deleted: true })
    },
  })
}
