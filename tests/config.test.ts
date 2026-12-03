import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { getConfig, setBoundPort, DEFAULT_PORT } from '@lib/config'

const VARS = ['SPINFLIP_HOME', 'PORT', 'SPINFLIP_TMUX_SOCKET', 'SPINFLIP_ENABLE_FAKE_PROVIDER'] as const
let saved: Record<string, string | undefined>
let tmp: string

beforeEach(() => {
  saved = Object.fromEntries(VARS.map((v) => [v, process.env[v]]))
  for (const v of VARS) delete process.env[v]
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-config-'))
  process.env.SPINFLIP_HOME = path.join(tmp, 'home')
  setBoundPort(null)
})

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v]
    else process.env[v] = saved[v]
  }
  setBoundPort(null)
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('getConfig', () => {
  it('uses the defaults', () => {
    const c = getConfig()
    expect(c.port).toBe(DEFAULT_PORT)
    expect(c.host).toBe('127.0.0.1')
    expect(c.baseUrl).toBe('http://127.0.0.1:1420')
    expect(c.tmuxSocket).toBe('spinflip')
    expect(c.enableFakeProvider).toBe(false)
    expect(c.maxTeamSize).toBe(8)
    expect(c.webDist.endsWith(path.join('web', 'dist'))).toBe(true)
  })

  it('defaults SPINFLIP_HOME to ~/.spinflip', () => {
    delete process.env.SPINFLIP_HOME
    // Point HOME at the temp dir so the default isn't created in the real home.
    const realHome = process.env.HOME
    process.env.HOME = tmp
    try {
      expect(getConfig().home).toBe(path.join(tmp, '.spinflip'))
    } finally {
      process.env.HOME = realHome
    }
  })

  it('creates the home directory with mode 0700 and derives file paths from it', () => {
    const c = getConfig()
    const home = path.join(tmp, 'home')
    expect(c.home).toBe(home)
    expect(fs.statSync(home).mode & 0o777).toBe(0o700)
    expect(c.dbPath).toBe(path.join(home, 'spinflip.db'))
    expect(c.agentsFile).toBe(path.join(home, 'agents.json'))
    expect(c.teamsFile).toBe(path.join(home, 'teams.json'))
    expect(c.schedulesFile).toBe(path.join(home, 'schedules.json'))
    expect(c.avatarsDir).toBe(path.join(home, 'avatars'))
    expect(c.backupsDir).toBe(path.join(home, 'backups'))
    expect(c.operatorKeyFile).toBe(path.join(home, 'operator.key'))
  })

  it('lets each environment variable override its default', () => {
    process.env.PORT = '25001'
    process.env.SPINFLIP_TMUX_SOCKET = 'sf-test-x'
    process.env.SPINFLIP_ENABLE_FAKE_PROVIDER = '1'
    const c = getConfig()
    expect(c.port).toBe(25001)
    expect(c.baseUrl).toBe('http://127.0.0.1:25001')
    expect(c.tmuxSocket).toBe('sf-test-x')
    expect(c.enableFakeProvider).toBe(true)
  })

  it('ignores an invalid PORT', () => {
    process.env.PORT = 'not-a-port'
    expect(getConfig().port).toBe(DEFAULT_PORT)
  })

  it('reports the bound port once the server has one', () => {
    process.env.PORT = '0'
    setBoundPort(43210)
    expect(getConfig().baseUrl).toBe('http://127.0.0.1:43210')
  })
})
