import { execFileSync } from 'node:child_process'
// Terminal focus: clicking a card, or pressing Wake or Restart on it, opens the
// agent's terminal and puts the cursor in it (typing reaches the agent). A wake
// the operator didn't click (API, another agent) opens no tab, and a reconnect
// never pulls the cursor out of whatever the operator is typing in.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (const name of ['alice', 'bob', 'carol']) await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir })
await op.call('POST', '/api/agents/bob/wake', {})
const step = (s) => console.log('✓', s)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const card = (n) => `document.querySelector('[data-agent-card="${n}"]')`
const tabs = `[...document.querySelectorAll('[data-tab]')].map((t) => t.dataset.tab).join(',')`
const visible = (n) => `getComputedStyle(document.querySelector('[data-terminal-panel="${n}"]')).visibility === 'visible'`
const focused = `(document.activeElement?.closest('[data-terminal-view]')?.dataset.terminalView ?? document.activeElement?.id ?? '')`
const termText = (n) => `(document.querySelector('[data-terminal-panel="${n}"] .xterm-rows')?.innerText ?? '')`
const banner = (n) => `!!document.querySelector('[data-terminal-panel="${n}"] [data-testid=no-session]')`
const tmux = (...a) => execFileSync('tmux', ['-L', process.env.SPINFLIP_TMUX_SOCKET, ...a], { encoding: 'utf8' })

const b = await launch(9333, ['--disable-webgl'])
/** Type into whatever has focus, as a real keyboard would, then press Enter. */
async function type(text) {
  await b.send('Input.insertText', { text })
  for (const type of ['keyDown', 'keyUp'])
    await b.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : undefined })
}
async function reaches(agent, text) {
  await type(text)
  for (let i = 0; i < 40; i++, await sleep(150)) if (tmux('capture-pane', '-p', '-t', `=${agent}:`).includes(`received: ${text}`)) return
  throw new Error(`typing did not reach ${agent}: ${text}`)
}
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`!!${card('bob')} && !!${card('alice')}`)

  await b.eval(`${card('bob')}.click()`)
  await b.waitFor(`${visible('bob')} && ${termText('bob')}.includes('fake-agent ready') && ${focused} === 'bob'`, 10000)
  await reaches('bob', 'hello-bob')
  step("clicking an online agent's card opens its terminal with the cursor in it (typing reaches the agent)")

  await b.eval(`document.activeElement.blur()`)
  await b.eval(`${card('bob')}.click()`)
  await b.waitFor(`${focused} === 'bob'`)
  step('clicking the card of an already open terminal puts the cursor back in it')

  await b.eval(`__click('[data-agent-card="alice"] button', 'Wake')`)
  await b.waitFor(`${tabs} === 'bob,alice' && ${visible('alice')} && ${focused} === 'alice'`, 1500)
  step('pressing Wake opens the terminal right away, with the cursor in it')
  await b.waitFor(`!${banner('alice')} && ${termText('alice')}.includes('fake-agent ready')`, 15000)
  await b.waitFor(`${focused} === 'alice'`)
  await reaches('alice', 'hello-alice')
  step('the woken session attaches in that tab and keeps the cursor (typing reaches the agent)')

  await b.eval(`document.querySelector('[data-tab="bob"]').click()`)
  await b.waitFor(`${visible('bob')} && ${focused} === 'bob'`)
  step('clicking a terminal tab puts the cursor in that terminal')

  // Quit alice's CLI so her card offers Restart.
  tmux('send-keys', '-t', '=alice:', '/exit', 'Enter')
  await b.waitFor(`!!__q('[data-agent-card="alice"] button', 'Restart')`, 15000)
  await b.eval(`__click('[data-agent-card="alice"] button', 'Restart')`)
  await b.waitFor(`${visible('alice')} && ${focused} === 'alice'`, 1500)
  await b.waitFor(`${termText('alice')}.includes('fake-agent ready') && !${banner('alice')}`, 20000)
  await b.waitFor(`${focused} === 'alice'`)
  step('Restart switches to the terminal with the cursor in it, too')

  await op.call('POST', '/api/agents/carol/wake', {})
  await sleep(4000)
  if ((await b.eval(tabs)) !== 'bob,alice') throw new Error('a wake not clicked in the UI opened a tab: ' + (await b.eval(tabs)))
  if ((await b.eval(focused)) !== 'alice') throw new Error('a wake not clicked in the UI moved the cursor')
  step('a wake not clicked in the UI (API / another agent) opens no tab and leaves the cursor alone')

  // The operator is typing elsewhere while the visible terminal reconnects.
  await b.eval(`(() => { const i = document.createElement('input'); i.id = 'elsewhere'; document.body.appendChild(i); i.focus(); return true })()`)
  tmux('kill-session', '-t', '=alice')
  await b.waitFor(banner('alice'), 10000)
  await op.call('POST', '/api/agents/alice/wake', {})
  await b.waitFor(`!${banner('alice')} && ${termText('alice')}.includes('fake-agent ready')`, 15000)
  await sleep(1500)
  if ((await b.eval(focused)) !== 'elsewhere') throw new Error('a reconnect stole the cursor: ' + (await b.eval(focused)))
  step('a reconnect of the visible terminal does not pull the cursor out of another input')

  await b.shot(`${out}.png`)
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
