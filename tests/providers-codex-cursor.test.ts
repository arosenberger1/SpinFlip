import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import os from 'os'
import { CODEX_LAUNCHER, codexProvider, codexStatusLineArgs } from '@lib/providers/codex'
import { agentCursorConfigDir, cursorProvider, prepareCursorConfigDir } from '@lib/providers/cursor'
import { getConfig } from '@lib/config'
import { paneHasBlockingPrompt, type ProviderAdapter } from '@lib/providers'
import { composerHoldsText, isSubmitConfirmed, paneShowsTurnRunning } from '@lib/tmux-submit'
import type { Agent } from '@shared/types'

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'x',
  name: 'alice',
  provider: 'codex',
  workingDirectory: '/w',
  createdAt: 't',
  updatedAt: 't',
  ...over,
})
const dir = (name: string) => path.join(__dirname, 'fixtures', name)
const read = (d: string, f: string) => fs.readFileSync(path.join(dir(d), f), 'utf8')

describe('codex adapter', () => {
  it('buildCommand with no options and with every option', () => {
    const launch = ['sh', '-c', CODEX_LAUNCHER, 'codex', ...codexStatusLineArgs()]
    expect(codexProvider.buildCommand(agent())).toEqual(launch)
    expect(codexProvider.buildCommand(agent({ model: 'gpt-6', permissionMode: 'read-only', cliArgs: '--search' }))).toEqual([
      ...launch,
      '--model',
      'gpt-6',
      '-a',
      'on-request',
      '-s',
      'read-only',
      '--search',
    ])
    expect(codexProvider.buildCommand(agent({ permissionMode: 'bypass' }))).toEqual([...launch, '--dangerously-bypass-approvals-and-sandbox'])
  })

  it('the launcher adds --no-daemon only when `codex --help` lists it, and passes arguments through intact', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-codex-'))
    try {
      const run = (helpText: string) => {
        // A stand-in codex: prints help, or its arguments one per line.
        fs.writeFileSync(
          path.join(tmp, 'codex'),
          `#!/bin/sh\nif [ "$1" = --help ]; then printf '%s\\n' '${helpText}'; exit 0; fi\nfor a in "$@"; do printf '[%s]\\n' "$a"; done\n`,
          { mode: 0o755 },
        )
        const [cmd, ...args] = codexProvider.buildCommand(agent({ model: 'gpt 6', cliArgs: '--search' }))
        return execFileSync(cmd, args, { encoding: 'utf8', env: { ...process.env, PATH: `${tmp}:${process.env.PATH}` } })
          .trim()
          .split('\n')
      }
      const sl = codexStatusLineArgs().map((a) => `[${a}]`)
      expect(run('      --no-daemon   Run without the shared background server')).toEqual(['[--no-daemon]', ...sl, '[--model]', '[gpt 6]', '[--search]'])
      expect(run('  -m, --model <MODEL>')).toEqual([...sl, '[--model]', '[gpt 6]', '[--search]'])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('every permission mode maps to flags', () => {
    for (const m of codexProvider.permissionModes) {
      expect(codexProvider.buildCommand(agent({ permissionMode: m })).length).toBeGreaterThan(codexProvider.buildCommand(agent()).length)
    }
  })

  it("registers SpinFlip's status-line provider for this session, forwarding only the SPINFLIP_* variables", () => {
    const script = path.join(getConfig().repoRoot, 'bin', 'spinflip-statusline.mjs')
    expect(codexStatusLineArgs()).toEqual([
      '-c',
      'features.tui_extensions_statusline=true',
      '-c',
      'mcp_servers.spinflip_status.command="node"',
      '-c',
      `mcp_servers.spinflip_status.args=[${JSON.stringify(script)},"--codex"]`,
      '-c',
      'mcp_servers.spinflip_status.env_vars=["SPINFLIP_TOKEN","SPINFLIP_URL","SPINFLIP_AGENT"]',
      '-c',
      'tui.status_line_provider={server="spinflip_status",tool="statusline"}',
    ])
  })

  it('exits with /quit then Enter', () => {
    expect(codexProvider.exitSequence.filter((s) => s.text || s.key)).toEqual([{ text: '/quit' }, { key: 'Enter' }])
  })

  it('marker detection: text typed into the Codex composer is seen; the idle placeholder is not', () => {
    const idle = read('codex-prompts', 'negative-idle.txt')
    // The composer line with our text on it (Codex echoes typed text right after `› `).
    const typed = idle.replace('› Ask Codex to do anything', '› sf-ready-probe')
    expect(composerHoldsText(codexProvider.programKind, typed, 'sf-ready-probe')).toBe(true)
    expect(composerHoldsText(codexProvider.programKind, idle, 'sf-ready-probe')).toBe(false)
    // The trust prompt draws options with `›` too; the probe never "lands" there.
    expect(composerHoldsText(codexProvider.programKind, read('codex-prompts', 'trust-folder.txt'), 'sf-ready-probe')).toBe(false)
  })
})

describe('cursor adapter', () => {
  it('uses cursor-agent, not cursor', () => {
    expect(cursorProvider.binary).toBe('cursor-agent')
  })

  it('exits with Ctrl-C twice', () => {
    expect(cursorProvider.exitSequence.filter((s) => s.key)).toEqual([{ key: 'C-c' }, { key: 'C-c' }])
  })

  describe('composer detection (captured from cursor-agent 2026.11.22)', () => {
    const k = cursorProvider.programKind
    const cap = (f: string) => read('cursor-prompts', f)
    it('uses its own program kind', () => expect(k).toBe('cursor'))

    it('sees text typed into the boxed `→` composer, not the placeholders', () => {
      expect(composerHoldsText(k, cap('negative-typed-unsent.txt'), 'sf-ready-probe')).toBe(true)
      expect(composerHoldsText(k, cap('negative-typed-unsent.txt'), 'sf-ready-probe hello there')).toBe(true)
      for (const f of ['negative-idle.txt', 'negative-idle-after-turn.txt', 'negative-working.txt']) {
        expect(composerHoldsText(k, cap(f), 'sf-ready-probe')).toBe(false)
      }
    })

    it('ignores `→` outside the box: the approval list and the transcript echo', () => {
      // The approval list's selection cursor is `→ Run (once) (y)`, with no box around it.
      expect(composerHoldsText(k, cap('permission-shell.txt'), 'Run (once)')).toBe(false)
      // The submitted prompt is echoed above the box without a marker; the live box is empty.
      const echoed = cap('negative-idle-after-turn.txt')
      expect(echoed).toContain('Run the shell command uname -s')
      expect(composerHoldsText(k, echoed, 'Run the shell command uname -s')).toBe(false)
      expect(isSubmitConfirmed(k, echoed, 'Run the shell command uname -s', true)).toBe(true)
    })

    it('a running turn shows `ctrl+c to stop`: submit confirmed, and busy for message notices', () => {
      const working = cap('negative-working.txt')
      expect(isSubmitConfirmed(k, working, 'anything', false)).toBe(true)
      expect(paneShowsTurnRunning(k, working)).toBe(true)
      for (const f of ['negative-idle.txt', 'negative-idle-after-turn.txt', 'negative-typed-unsent.txt']) {
        expect(paneShowsTurnRunning(k, cap(f))).toBe(false)
      }
    })

    it('recognizes the stop hint on a composer row with one separating space', () => {
      const working = cap('negative-working.txt').replace(/ +ctrl\+c to stop/, ' ctrl+c to stop')
      expect(paneShowsTurnRunning(k, working)).toBe(true)
    })

    it('typed text not yet submitted is not confirmed', () => {
      expect(isSubmitConfirmed(k, cap('negative-typed-unsent.txt'), 'sf-ready-probe hello there', true)).toBe(false)
    })
  })

  it('buildCommand with no options and with every option', () => {
    const a = agent({ provider: 'cursor' })
    const launch = ['env', `CURSOR_CONFIG_DIR=${agentCursorConfigDir(a)}`, 'cursor-agent']
    expect(agentCursorConfigDir(a)).toBe(path.join(getConfig().home, 'cursor', 'alice'))
    expect(cursorProvider.buildCommand(a)).toEqual(launch)
    expect(cursorProvider.buildCommand(agent({ provider: 'cursor', model: 'sonnet-4', permissionMode: 'plan', cliArgs: '--add-dir /x' }))).toEqual([
      ...launch,
      '--model',
      'sonnet-4',
      '--mode',
      'plan',
      '--add-dir',
      '/x',
    ])
    expect(cursorProvider.buildCommand(agent({ provider: 'cursor', permissionMode: 'force' }))).toEqual([...launch, '--force'])
  })

  it('prepares a per-agent config folder: shared entries as symlinks, cli-config.json copied with the status line', () => {
    const user = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cursor-user-'))
    const a = agent({ provider: 'cursor', name: 'cur-prep' })
    const dir = agentCursorConfigDir(a)
    try {
      fs.mkdirSync(path.join(user, 'projects'))
      fs.writeFileSync(path.join(user, 'agent-cli-state.json'), '{}')
      fs.writeFileSync(path.join(user, 'cli-config.json'), JSON.stringify({ version: 1, model: { id: 'm' }, statusLine: { type: 'command', command: 'mine' } }))
      expect(prepareCursorConfigDir(a, user)).toBe(dir)
      expect(fs.readlinkSync(path.join(dir, 'projects'))).toBe(path.join(user, 'projects'))
      expect(fs.readlinkSync(path.join(dir, 'agent-cli-state.json'))).toBe(path.join(user, 'agent-cli-state.json'))
      expect(fs.lstatSync(path.join(dir, 'cli-config.json')).isSymbolicLink()).toBe(false)
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf8'))
      expect(cfg.model).toEqual({ id: 'm' }) // the user's settings carry over
      expect(cfg.statusLine).toEqual({
        type: 'command',
        command: `node '${path.join(getConfig().repoRoot, 'bin', 'spinflip-statusline.mjs')}'`,
        updateIntervalMs: 1000,
      })
      expect(fs.statSync(path.join(dir, 'cli-config.json')).mode & 0o777).toBe(0o600)
      // The user's own file is untouched.
      expect(JSON.parse(fs.readFileSync(path.join(user, 'cli-config.json'), 'utf8')).statusLine.command).toBe('mine')
      // Allowlist entries the agent's session added survive the next wake; the user's own list still applies.
      const agentCfg = JSON.parse(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf8'))
      agentCfg.permissions = { allow: ['Shell(ls)', 'Shell(spinflip)'], deny: ['Shell(rm)'] }
      fs.writeFileSync(path.join(dir, 'cli-config.json'), JSON.stringify(agentCfg))
      fs.writeFileSync(path.join(user, 'cli-config.json'), JSON.stringify({ version: 1, permissions: { allow: ['Shell(ls)', 'Shell(git)'], deny: [] } }))
      prepareCursorConfigDir(a, user)
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf8')).permissions).toEqual({
        allow: ['Shell(ls)', 'Shell(git)', 'Shell(spinflip)'],
        deny: ['Shell(rm)'],
      })
      // A real folder Cursor created in the agent's folder is never replaced; a second run is fine.
      fs.mkdirSync(path.join(user, 'chats'))
      fs.mkdirSync(path.join(dir, 'chats'))
      prepareCursorConfigDir(a, user)
      expect(fs.lstatSync(path.join(dir, 'chats')).isSymbolicLink()).toBe(false)
    } finally {
      fs.rmSync(user, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a user with no Cursor folder yet still gets a config with the status line', () => {
    const a = agent({ provider: 'cursor', name: 'cur-fresh' })
    try {
      const dir = prepareCursorConfigDir(a, path.join(os.tmpdir(), 'sf-no-such-cursor-dir'))
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf8')).statusLine.type).toBe('command')
    } finally {
      fs.rmSync(agentCursorConfigDir(a), { recursive: true, force: true })
    }
  })
})

function fixtureSuite(name: string, adapter: ProviderAdapter, expectedPrompts: string[]) {
  describe(`${adapter.id} blocking prompts`, () => {
    const files = fs.readdirSync(dir(name))
    const prompts = files.filter((f) => !f.startsWith('negative-'))
    const negatives = files.filter((f) => f.startsWith('negative-'))
    it('has the expected fixtures', () => {
      expect(prompts.sort()).toEqual(expectedPrompts)
      expect(negatives.length).toBeGreaterThanOrEqual(1)
    })
    it.each(prompts)('detects the open prompt in %s', (f) => expect(paneHasBlockingPrompt(adapter, read(name, f))).toBe(true))
    it.each(negatives)('does not flag %s', (f) => expect(paneHasBlockingPrompt(adapter, read(name, f))).toBe(false))
  })
}

fixtureSuite('codex-prompts', codexProvider, ['approval-command.txt', 'trust-folder.txt', 'update-available.txt'])
fixtureSuite('cursor-prompts', cursorProvider, ['login-required.txt', 'permission-shell.txt', 'skip-tell-instead.txt', 'trust-workspace.txt'])
