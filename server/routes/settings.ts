/** GET and PATCH /api/settings: the global memory and threshold settings. */
import type { Router } from '../router'
import { readJson, sendJson, sendResult } from '../http'
import { getSettings, updateSettings } from '@lib/settings'
import type { SettingsPatch } from '@shared/types'

export function registerSettingsRoutes(router: Router): void {
  router.addRoute({
    method: 'GET',
    path: '/api/settings',
    auth: 'any',
    handler: ({ res }) => sendJson(res, 200, getSettings()),
  })

  router.addRoute({
    method: 'PATCH',
    path: '/api/settings',
    auth: 'operator',
    handler: async ({ req, res }) => sendResult(res, await updateSettings(await readJson<SettingsPatch>(req))),
  })
}
