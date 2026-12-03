import { execFileSync } from 'node:child_process'
// Agent cards in the left menu: clicking a card opens or focuses its terminal;
// the buttons on it (Edit, Hibernate…) do not. A hibernated agent's tab says
// there is no session and stays still (no retry flicker), keeps its last
// output, and reconnects by itself when the agent is woken. The card layout:
// status pill, unread envelope, gear Edit button, and the activity
// indicator going Ready → Needs input → Working, captured in both themes.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (const name of ['alice', 'bob', 'carol']) await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir })
await op.call('POST', '/api/agents/alice/wake', {})
await op.call('POST', '/api/agents/bob/wake', {})
const step = (s) => console.log('✓', s)
const card = (n) => `document.querySelector('[data-agent-card="${n}"]')`
const tabs = `[...document.querySelectorAll('[data-tab]')].map((t) => t.dataset.tab).join(',')`
const visible = (n) => `getComputedStyle(document.querySelector('[data-terminal-panel="${n}"]')).visibility === 'visible'`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const termText = (n) => `(document.querySelector('[data-terminal-panel="${n}"] .xterm-rows')?.innerText ?? '')`
const banner = (n) => `!!document.querySelector('[data-terminal-panel="${n}"] [data-testid=no-session]')`
const redError = (n) => `!!document.querySelector('[data-terminal-panel="${n}"] .text-red-400')`
// Sample the panel for `ms`: the no-session note must stay up, with no error banner, the whole time.
async function steady(n, ms) {
  const states = new Set()
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) states.add(`${await b.eval(banner(n))}/${await b.eval(redError(n))}`)
  return [...states].join(' ')
}
// No WebGL, so xterm draws DOM rows whose text the check can read.
const b = await launch(9333, ['--disable-webgl'])
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`${card('alice')}?.getAttribute('role') === 'button' && ${card('bob')}?.getAttribute('role') === 'button'`)
  if (await b.eval(`!![...document.querySelectorAll('[data-agent-card] button')].find((x) => x.textContent.trim() === 'Terminal')`))
    throw new Error('a Terminal button is still on a card')
  step('no Terminal button on the cards')

  await b.eval(`${card('alice')}.querySelector('[data-testid=agent-name]').click()`)
  await b.waitFor(`${tabs} === 'alice' && ${visible('alice')}`)
  step("clicking alice's card opens her terminal")
  await b.eval(`${card('bob')}.click()`)
  await b.waitFor(`${tabs} === 'alice,bob' && ${visible('bob')}`)
  await b.eval(`${card('alice')}.click()`)
  await b.waitFor(`${visible('alice')}`)
  if ((await b.eval(tabs)) !== 'alice,bob') throw new Error('a second click opened a duplicate tab: ' + (await b.eval(tabs)))
  step("clicking an open agent's card focuses its existing tab (no duplicate)")

  await b.eval(`__click('[data-agent-card="bob"] button', 'Edit')`)
  await b.waitFor(`!!document.querySelector('#agent-name')`)
  if (!(await b.eval(visible('alice')))) throw new Error('Edit switched the terminal')
  step('Edit opens the edit dialog and leaves the terminal alone')
  await b.eval(`__click('button', 'Cancel')`)
  await b.waitFor(`!document.querySelector('#agent-name')`)

  await b.eval(`${card('carol')}.click()`)
  await b.waitFor(`${tabs} === 'alice,bob,carol' && ${visible('carol')} && ${banner('carol')}`)
  const carol = await steady('carol', 4000)
  if (carol !== 'true/false') throw new Error('hibernated tab not steady: ' + carol)
  step('clicking a hibernated card opens a tab that says "No current session" and stays still (4 s sampled)')
  await b.shot(`${out}-no-session.png`)

  // Hibernate alice while her terminal is open, then wake her again.
  await b.eval(`document.querySelector('[data-tab="alice"]').click()`)
  await b.waitFor(`${visible('alice')} && ${termText('alice')}.includes('fake-agent ready')`)
  // End the session underneath (as a crash or a self-hibernate would): the
  // screen must keep its last output, without tmux's "[exited]" or a blank.
  execFileSync('tmux', ['-L', process.env.SPINFLIP_TMUX_SOCKET, 'kill-session', '-t', '=alice'])
  await b.waitFor(`${banner('alice')}`, 10000)
  const alice = await steady('alice', 8000) // longer than the 3 s retry delay, twice
  if (alice !== 'true/false') throw new Error('hibernated terminal flickered: ' + alice)
  const last = await b.eval(termText('alice'))
  if (!last.includes('fake-agent ready') || last.includes('[exited]')) throw new Error('last output not kept: ' + JSON.stringify(last).slice(0, 400))
  step('when the session ends, the last output stays under a steady "No current session" note (8 s sampled, no error banner, no "[exited]")')
  await b.eval(`__click('[data-agent-card="alice"] button', 'Wake')`)
  await b.waitFor(`!${banner('alice')} && ${termText('alice')}.includes('fake-agent ready')`, 15000)
  if (await b.eval(redError('alice'))) throw new Error('error banner after wake')
  step('waking reconnects the open tab by itself and shows the new session')

  // The card's parts, then bob's activity as his pane changes.
  const tmux = (...a) => execFileSync('tmux', ['-L', process.env.SPINFLIP_TMUX_SOCKET, ...a])
  const type = (n, text) => (tmux('send-keys', '-t', `=${n}:`, '-l', text), tmux('send-keys', '-t', `=${n}:`, 'Enter'))
  const activity = (n) => `${card(n)}?.querySelector('[data-testid=activity]')?.dataset.activity`
  // To hibernated carol, so no notice is typed into bob's pane while the check types there.
  await op.call('POST', '/api/messages', { to: 'carol', subject: 'hello', body: 'a note' })
  await b.waitFor(`${card('carol')}.querySelector('[data-testid=unread]')?.textContent === '1' && ${activity('bob')} === 'ready'`, 10000)
  const parts = await b.eval(
    `(() => { const c = ${card('bob')}; const s = c.querySelector('[data-testid=status]'); const edit = [...c.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Edit'); return [s.dataset.status, s.textContent, getComputedStyle(c.querySelector('img, div.rounded-lg')).borderRadius, !!edit?.querySelector('svg'), edit && getComputedStyle(edit.querySelector('span')).position, ${activity('carol')}].join() })()`,
  )
  if (parts !== 'online,Online,8px,true,absolute,asleep') throw new Error('card parts: ' + parts)
  step('the card: an "Online" pill, a rounded-square avatar, a gear-only Edit, a 1-unread envelope on carol, "Ready" for bob and "Asleep" for carol')
  type('bob', '!prompt')
  await b.waitFor(`${activity('bob')} === 'waiting'`, 10000)
  await b.shot(`${out}-waiting.png`)
  type('bob', '1')
  await b.waitFor(`${activity('bob')} === 'ready'`, 10000)
  // The fake CLI has no turn line of its own; print a Claude-shaped one.
  type('bob', `!printf '\\342\\234\\273 Pondering\\342\\200\\246\\n'`)
  await b.waitFor(`${activity('bob')} === 'working' && !!${card('bob')}.querySelector('[data-activity=working] svg circle')`, 10000)
  step('bob goes Needs input (a prompt open), Ready (answered), then Working (a turn line), with the dots spinner')
  for (const theme of ['dark', 'light']) {
    await b.eval(`document.querySelector('[data-panel-tab="settings"]').click()`)
    await b.waitFor(`!!document.querySelector('[data-theme-option=${theme}]')`)
    await b.eval(`document.querySelector('[data-theme-option=${theme}]').click()`)
    await b.waitFor(`document.documentElement.dataset.theme === '${theme}'`)
    await b.shot(`${out}-${theme}.png`)
  }
  step('cards captured in dark and light')

  await b.eval(`${card('bob')}.focus()`)
  await b.eval(`${card('bob')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`)
  await b.waitFor(visible('bob'))
  step('Enter on a focused card opens it too')
  await b.shot(`${out}.png`)
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
