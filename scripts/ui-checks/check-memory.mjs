// Memory and context thresholds in the UI: the global
// settings save and reload; the agent dialog keeps the agent's own settings and
// shows the effective ones; the Memory tab follows the
// open terminal; an attention flag shows on the card and can be dismissed.
// Both themes.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (const name of ['alice', 'bob']) await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir })
const step = (s) => console.log('✓', s)
const card = (name) => `document.querySelector('[data-agent-card="${name}"]')`
const status = (name) => `${card(name)}?.querySelector('[data-testid=status]')?.dataset.status`
const tab = (t) => `document.querySelector('[data-panel-tab="${t}"]')`
const tmux = (...args) => execFileSync('tmux', ['-L', process.env.SPINFLIP_TMUX_SOCKET, ...args], { encoding: 'utf8' })
/** The pane's text, or '' while there is no session (a restart briefly leaves the tmux server with none). */
const pane = (name) => {
  try {
    return tmux('capture-pane', '-p', '-J', '-t', `=${name}:`, '-S', '-')
  } catch {
    return ''
  }
}
const typeInto = (name, text) => {
  tmux('send-keys', '-t', `=${name}:`, '-l', text)
  tmux('send-keys', '-t', `=${name}:`, 'Enter')
}
const b = await launch()
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`!!${card('alice')}`)

  // Global settings: header, cards, switches; save, reload, still there.
  const panel = '[data-testid=settings-panel]'
  const saveChanges = `__click('${panel} [data-testid=settings-footer] button[type=submit]', 'Save Changes')`
  const savedNote = `document.querySelector('${panel} [data-testid=settings-footer] [role=status]')?.textContent === 'Saved.'`
  const memSwitch = `document.querySelector('${panel} [role=switch][data-field=memory]')`
  const thrSwitch = `document.querySelector('[data-testid=settings-threshold] [role=switch][data-field=enabled]')`
  await b.eval(`${tab('settings')}.click()`)
  await b.waitFor(`!!document.querySelector('[data-testid=context-settings]')`)
  const layout = await b.eval(
    `[document.querySelector('${panel} h2').textContent.trim(), [...document.querySelectorAll('${panel} section h3')].map((h) => h.textContent).join('/'), document.querySelector('label[for=settings-timeout]').textContent, ${memSwitch}.getAttribute('aria-checked'), ${thrSwitch}.getAttribute('aria-checked')].join(' | ')`,
  )
  if (layout !== 'Global Settings | Theme/Memory/Context Threshold | Time to answer a checkpoint request (minutes) | true | false')
    throw new Error('settings layout: ' + layout)
  // The switches work from the keyboard too: Space on the focused memory switch turns it off, and again on.
  for (const want of ['false', 'true']) {
    await b.eval(`${memSwitch}.focus()`)
    await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
    await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
    await b.waitFor(`${memSwitch}.getAttribute('aria-checked') === '${want}'`)
  }
  step('Global Settings header; Theme, Memory and Context Threshold cards; the relabelled time limit; the switches toggle by keyboard')
  await b.eval(`
    __fill(document.querySelector('#settings-timeout'), '3');
    __fill(document.querySelector('#settings-kept'), '10');
    __fill(document.querySelector('#settings-pct'), '65');
    __fill(document.querySelector('#settings-action'), 'compact');`)
  // The switch in its own step: React applies it after the script that clicked it, so a later field change in the same script would undo it.
  await b.eval(`${thrSwitch}.click()`)
  await b.waitFor(`${thrSwitch}.getAttribute('aria-checked') === 'true' && document.querySelector('#settings-pct').value === '65'`)
  await b.eval(saveChanges)
  await b.waitFor(savedNote)
  const s = await op.call('GET', '/api/settings')
  if (
    JSON.stringify(s) !==
    JSON.stringify({ memory: true, contextThreshold: { enabled: true, thresholdPct: 65, action: 'compact' }, checkpointTimeoutMin: 3, checkpointsKept: 10 })
  )
    throw new Error('settings not saved: ' + JSON.stringify(s))
  await b.goto(new URL(loginUrl).origin + '/')
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`!!${tab('settings')}`)
  await b.eval(`${tab('settings')}.click()`)
  await b.waitFor(
    `document.querySelector('#settings-pct')?.value === '65' && document.querySelector('#settings-action')?.value === 'compact' && document.querySelector('#settings-timeout')?.value === '3' && ${thrSwitch}?.getAttribute('aria-checked') === 'true'`,
  )
  step('global settings save and reload (threshold on, 65%, compact; 3 minutes; 10 kept)')
  await b.shot(`${out}-settings.png`)

  // Reset fills in the defaults without saving; Save Changes then saves them; the custom values go back afterwards.
  await b.eval(`__click('${panel} [data-testid=settings-footer] button', 'Reset')`)
  await b.waitFor(
    `document.querySelector('#settings-pct')?.value === '75' && document.querySelector('#settings-action')?.value === 'restart' && document.querySelector('#settings-timeout')?.value === '5' && document.querySelector('#settings-kept')?.value === '20' && ${thrSwitch}.getAttribute('aria-checked') === 'false' && ${memSwitch}.getAttribute('aria-checked') === 'true'`,
  )
  if ((await op.call('GET', '/api/settings')).checkpointTimeoutMin !== 3) throw new Error('Reset saved without Save Changes')
  await b.eval(saveChanges)
  await b.waitFor(savedNote)
  const d = await op.call('GET', '/api/settings')
  if (
    JSON.stringify(d) !==
    JSON.stringify({ memory: true, contextThreshold: { enabled: false, thresholdPct: 75, action: 'restart' }, checkpointTimeoutMin: 5, checkpointsKept: 20 })
  )
    throw new Error('defaults not saved: ' + JSON.stringify(d))
  await op.call('PATCH', '/api/settings', s)
  step('Reset fills in the defaults without saving; Save Changes saves them')

  // Alice: memory off and her own threshold, so restart falls back to compact.
  await b.eval(`__click('${'[data-agent-card="alice"]'} button', 'Edit')`)
  await b.waitFor(`!!document.querySelector('[data-testid=agent-dialog] [data-step="3"]')`)
  await b.eval(`document.querySelector('[data-testid=agent-dialog] [data-step="3"]').click()`)
  await b.waitFor(`!!document.querySelector('#agent-threshold-mode')`)
  await b.eval(`__fill(document.querySelector('#agent-memory'), 'off')`)
  await b.waitFor(`document.querySelector('#agent-memory').value === 'off'`)
  await b.eval(`__fill(document.querySelector('#agent-threshold-mode'), 'own')`)
  await b.waitFor(`!!document.querySelector('#agent-pct')`)
  await b.eval(`__fill(document.querySelector('#agent-pct'), '40'); __fill(document.querySelector('#agent-action'), 'restart')`)
  await b.eval(`__click('[role=dialog] button[type=submit]', 'Save')`)
  await b.waitFor(`!document.querySelector('[data-testid=agent-dialog]')`)
  await b.eval(`__click('${'[data-agent-card="alice"]'} button', 'Edit')`)
  await b.waitFor(`!!document.querySelector('[data-testid=agent-dialog] [data-step="3"]')`)
  await b.eval(`document.querySelector('[data-testid=agent-dialog] [data-step="3"]').click()`)
  await b.waitFor(`(document.querySelector('[data-testid=effective-context]')?.innerText ?? '').includes('Restart needs memory; compacting instead')`)
  const eff = await b.eval(`document.querySelector('[data-testid=effective-context]').innerText`)
  if (!eff.includes('memory off (its own)') || !eff.includes('threshold 40%, compact (its own)')) throw new Error('effective settings: ' + eff)
  await b.shot(`${out}-agent-dialog.png`)
  await b.eval(`__click('[role=dialog] button', 'Cancel')`)
  step('an agent shows its effective settings and the fallback: "' + eff.replace(/\n/g, ' / ') + '"')

  // The Memory tab follows the open terminal.
  if (!(await b.eval(`${tab('memory')}.disabled`))) throw new Error('Memory tab enabled with no terminal open')
  await b.eval(`__click('[data-agent-card="bob"] button', 'Wake')`)
  await b.waitFor(`${status('bob')} === 'online'`, 15000)
  await b.waitFor(`!${tab('memory')}.disabled`)
  await b.eval(`${tab('memory')}.click()`)
  await b.waitFor(`(document.querySelector('[data-testid=memory-empty] h2')?.textContent ?? '') === 'No checkpoints yet.'`)
  const sections = ['Objective', 'Progress', 'Decisions', 'Failed attempts', 'Outstanding work', 'Files', 'Resume instructions', 'Keep']
  fs.writeFileSync(path.join(workDir, 'cp.md'), sections.map((h) => `## ${h}\n${h === 'Objective' ? 'Check the Memory tab.' : 'None'}\n`).join('\n'))
  typeInto('bob', `!spinflip memory save --file ${path.join(workDir, 'cp.md')}`)
  await b.waitFor(`!!document.querySelector('[data-testid=memory-panel] button[aria-label=Refresh]')`)
  for (let i = 0; i < 20 && !(await b.eval(`!!document.querySelector('[data-checkpoint]')`)); i++) {
    await b.eval(`document.querySelector('[data-testid=memory-panel] button[aria-label=Refresh]').click()`)
    await new Promise((r) => setTimeout(r, 300))
  }
  await b.eval(`document.querySelector('[data-checkpoint]').click()`)
  await b.waitFor(`(document.querySelector('[data-testid=checkpoint-text]')?.textContent ?? '').includes('Check the Memory tab.')`)
  await b.shot(`${out}-memory-tab.png`)
  step("the Memory tab is off until a terminal is open, then lists that agent's checkpoints and opens one read-only")

  // An attention flag: two rejected saves fail the checkpoint; bob stays online with a badge.
  fs.writeFileSync(path.join(workDir, '.fake-checkpoint'), 'invalid')
  await b.eval(`__click('[data-agent-card="bob"] button', 'Hibernate')`)
  await b.waitFor(`!!${card('bob')}.querySelector('[data-testid=attention]')`, 15000)
  const reason = await b.eval(`${card('bob')}.querySelector('[data-testid=attention]').innerText`)
  if (!reason.includes('checkpoint not saved: it was rejected twice') || (await b.eval(status('bob'))) !== 'online') throw new Error('flag: ' + reason)
  await b.shot(`${out}-attention-dark.png`)
  step('a failed checkpoint shows "' + reason.trim() + '" on the card; bob stays online')

  // Light theme.
  await b.eval(`${tab('settings')}.click()`)
  await b.waitFor(`!!document.querySelector('[data-theme-option=light]')`)
  await b.eval(`document.querySelector('[data-theme-option=light]').click()`)
  await b.waitFor(`document.documentElement.dataset.theme === 'light'`)
  await b.shot(`${out}-light.png`)
  await b.eval(`${card('bob')}.querySelector('[data-testid=attention] button[aria-label=Dismiss]').click()`)
  await b.waitFor(`!${card('bob')}.querySelector('[data-testid=attention]')`)
  step('dismissing the flag removes the badge (light theme screenshot taken)')

  // Threshold flows. bob's own threshold is 60%, restart; memory is on globally.
  fs.writeFileSync(path.join(workDir, '.fake-checkpoint'), 'valid')
  await op.call('PATCH', '/api/agents/bob', { contextThreshold: { enabled: true, thresholdPct: 60, action: 'restart' } })
  const before = (await op.call('GET', '/api/agents/bob/checkpoints')).checkpoints.length
  typeInto('bob', '/context 65')
  await b.waitFor(`(${card('bob')}?.innerText ?? '').includes('Saving checkpoint')`, 10000).catch(() => {}) // brief: the fake agent answers at once
  for (let i = 0; i < 60 && (await op.call('GET', '/api/agents/bob/checkpoints')).checkpoints.length === before; i++)
    await new Promise((r) => setTimeout(r, 250))
  const cp = (await op.call('GET', '/api/agents/bob/checkpoints')).checkpoints[0]
  if (cp?.reason !== 'threshold' || cp.contextPct !== 65) throw new Error('no threshold checkpoint: ' + JSON.stringify(cp))
  await b.waitFor(`${status('bob')} === 'online'`, 20000)
  for (let i = 0; i < 40 && !pane('bob').includes('received: Before acting on anything else, run `spinflip brief`'); i++)
    await new Promise((r) => setTimeout(r, 250))
  if (!pane('bob').includes('received: Before acting on anything else, run `spinflip brief`'))
    throw new Error('the restarted session was not told to fetch its memory')
  await b.eval(`${tab('memory')}.click()`)
  await b.waitFor(`!!document.querySelector('[data-testid=memory-panel] button[aria-label=Refresh]')`)
  await b.eval(`document.querySelector('[data-testid=memory-panel] button[aria-label=Refresh]').click()`)
  await b.waitFor(`(document.querySelector('[data-testid=checkpoint-list]')?.innerText ?? '').includes('at the threshold · context 65%')`)
  await b.shot(`${out}-threshold-restart.png`)
  step("bob's threshold 60%, restart: at 65% bob saved a checkpoint, restarted, and the new session was told to run spinflip brief; the Memory tab lists it")

  // Memory off: the restart setting falls back to compact, with no checkpoint.
  await op.call('PATCH', '/api/agents/bob', { memory: false })
  typeInto('bob', '/context 20') // the restarted session's first report, below: armed
  await new Promise((r) => setTimeout(r, 800))
  typeInto('bob', '/context 80')
  for (let i = 0; i < 60 && !pane('bob').includes('compacted (context 27%)'); i++) await new Promise((r) => setTimeout(r, 250))
  if (!pane('bob').includes('compacted (context 27%)')) throw new Error('memory off: no compact')
  if ((await op.call('GET', '/api/agents/bob/checkpoints')).checkpoints.length !== before + 1) throw new Error('memory off: a checkpoint was saved')
  await b.eval(`__click('[data-agent-card="bob"] button', 'Edit')`)
  await b.waitFor(`!!document.querySelector('[data-testid=agent-dialog] [data-step="3"]')`)
  await b.eval(`document.querySelector('[data-testid=agent-dialog] [data-step="3"]').click()`)
  await b.waitFor(`(document.querySelector('[data-testid=effective-context]')?.innerText ?? '').includes('Restart needs memory; compacting instead')`)
  await b.shot(`${out}-memory-off.png`)
  await b.eval(`__click('[role=dialog] button', 'Cancel')`)
  step('memory off: at 80% the CLI was told to compact (no checkpoint), and the agent dialog explains the fallback')
  await op.call('POST', '/api/agents/bob/hibernate', { summary: false })
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
