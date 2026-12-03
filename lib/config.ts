/**
 * SpinFlip configuration, read from the environment on every call so tests can
 * change variables between cases.
 *
 *   SPINFLIP_HOME                  data directory (default ~/.spinflip, created 0700)
 *   PORT                           server port (default 1420)
 *   SPINFLIP_TMUX_SOCKET           tmux socket name for `tmux -L` (default "spinflip")
 *   SPINFLIP_ENABLE_FAKE_PROVIDER  "1" enables the test-only fake provider
 *   SPINFLIP_HIDE_LOGIN_URL        "1": don't print the login URL at startup (set by the systemd unit)
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

export const DEFAULT_PORT = 1420
export const HOST = '127.0.0.1'
export { MAX_TEAM_SIZE } from '@shared/constants'
import { MAX_TEAM_SIZE } from '@shared/constants'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export interface Config {
  home: string
  dbPath: string
  avatarsDir: string
  backupsDir: string
  agentsFile: string
  teamsFile: string
  schedulesFile: string
  settingsFile: string
  operatorKeyFile: string
  port: number
  host: string
  baseUrl: string
  tmuxSocket: string
  enableFakeProvider: boolean
  maxTeamSize: number
  repoRoot: string
  webDist: string
}

/**
 * The port the server actually bound to. Set by startServer, so `baseUrl` is
 * right even when the server was started with port 0 (an ephemeral port).
 */
let boundPort: number | null = null

export function setBoundPort(port: number | null): void {
  boundPort = port
}

/** The tmux socket name for `tmux -L`. Cheap: no filesystem side effects. */
export function tmuxSocketName(): string {
  return process.env.SPINFLIP_TMUX_SOCKET?.trim() || 'spinflip'
}

function resolveHome(): string {
  const raw = process.env.SPINFLIP_HOME?.trim()
  if (!raw) return path.join(os.homedir(), '.spinflip')
  if (raw === '~') return os.homedir()
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2))
  return path.resolve(raw)
}

function resolvePort(): number {
  if (boundPort !== null) return boundPort
  const n = parseInt(process.env.PORT ?? '', 10)
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : DEFAULT_PORT
}

export function getConfig(): Config {
  const home = resolveHome()
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const port = resolvePort()
  return {
    home,
    dbPath: path.join(home, 'spinflip.db'),
    avatarsDir: path.join(home, 'avatars'),
    backupsDir: path.join(home, 'backups'),
    agentsFile: path.join(home, 'agents.json'),
    teamsFile: path.join(home, 'teams.json'),
    schedulesFile: path.join(home, 'schedules.json'),
    settingsFile: path.join(home, 'settings.json'),
    operatorKeyFile: path.join(home, 'operator.key'),
    port,
    host: HOST,
    baseUrl: `http://${HOST}:${port}`,
    tmuxSocket: tmuxSocketName(),
    enableFakeProvider: process.env.SPINFLIP_ENABLE_FAKE_PROVIDER === '1',
    maxTeamSize: MAX_TEAM_SIZE,
    repoRoot: REPO_ROOT,
    webDist: path.join(REPO_ROOT, 'web', 'dist'),
  }
}
