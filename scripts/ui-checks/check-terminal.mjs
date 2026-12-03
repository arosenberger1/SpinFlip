import { execFileSync } from 'node:child_process'
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (const name of ['alice', 'bob']) {
  await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir })
  await op.call('POST', `/api/agents/${name}/wake`, {})
}
const pane = (name) => execFileSync('tmux', ['-L', process.env.SPINFLIP_TMUX_SOCKET, 'capture-pane', '-p', '-t', `=${name}:`], { encoding: 'utf8' })
const step = (s) => console.log('✓', s)
const termText = (name) =>
  `(() => { const p = document.querySelector('[data-terminal-panel="${name}"]'); const rows = p?.querySelector('.xterm-rows'); return rows ? rows.innerText : (p ? '<<no DOM rows: ' + (p.querySelector('canvas') ? 'canvas renderer' : 'empty') + '>>' : '') })()`

async function openTerminal(b, name) {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`!!document.querySelector('[data-agent-card="${name}"]')`)
  await b.eval(`document.querySelector('[data-agent-card="${name}"]').click()`)
  try {
    await b.waitFor(`${termText(name)}.includes('fake-agent ready')`, 10000)
  } catch (e) {
    console.log('DEBUG text:', JSON.stringify(await b.eval(termText(name))).slice(0, 400))
    console.log('DEBUG panel html:', await b.eval(`document.querySelector('[data-terminal-panel="${name}"]')?.innerHTML.slice(0, 600)`))
    console.log('DEBUG errors:', b.consoleErrors())
    await b.shot(`${out}-debug.png`)
    throw e
  }
}

async function type(b, name, text) {
  await b.eval(`document.querySelector('[data-terminal-panel="${name}"] .xterm-helper-textarea').focus()`)
  await b.send('Input.insertText', { text })
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
  await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
}

const NO_WEBGL = ['--disable-3d-apis'] // xterm falls back to its DOM renderer, whose text we can read
const b1 = await launch(9333, NO_WEBGL)
const b2 = await launch(9334, NO_WEBGL)
try {
  await openTerminal(b1, 'alice')
  const renderer = await b1.eval(termText('alice'))
  if (renderer.startsWith('<<')) throw new Error('cannot read terminal text: ' + renderer)
  await openTerminal(b2, 'alice')
  step('alice terminal open in two separate browsers')

  await type(b1, 'alice', 'typed-in-browser-one')
  const end = Date.now() + 5000
  while (!pane('alice').includes('received: typed-in-browser-one')) {
    if (Date.now() > end) throw new Error('CLI never received the text:\n' + pane('alice'))
    await new Promise((r) => setTimeout(r, 100))
  }
  step('typing in the browser reached the CLI (tmux pane shows "received: typed-in-browser-one")')
  await b2.waitFor(`${termText('alice')}.includes('received: typed-in-browser-one')`, 5000)
  step('the second browser shows the same output')
  await type(b2, 'alice', 'typed-in-browser-two')
  await b1.waitFor(`${termText('alice')}.includes('received: typed-in-browser-two')`, 5000)
  step('and the other way round')

  await b1.eval(`document.querySelector('[data-agent-card="bob"]').click()`)
  await b1.waitFor(`${termText('bob')}.includes('fake-agent ready')`, 10000)
  const hidden = await b1.eval(`getComputedStyle(document.querySelector('[data-terminal-panel="alice"]')).visibility`)
  await b1.eval(`document.querySelector('[data-tab="alice"]').click()`)
  await b1.waitFor(`getComputedStyle(document.querySelector('[data-terminal-panel="alice"]')).visibility === 'visible'`)
  const kept = await b1.eval(
    `${termText('alice')}.includes('received: typed-in-browser-one') && ${termText('alice')}.includes('received: typed-in-browser-two')`,
  )
  if (hidden !== 'hidden' || !kept) throw new Error(`tab switch: hidden=${hidden} kept=${kept}`)
  const size = await b1.eval(
    `(() => { const r = document.querySelector('[data-terminal-panel="bob"] .xterm-screen').getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })()`,
  )
  step(`switched to bob (alice hidden with visibility:hidden, bob's terminal ${size[0]}×${size[1]} px) and back: alice's scrollback is intact`)
  await b1.shot(`${out}.png`)
  await b1.eval(`__click('button[aria-label="Close bob terminal"]')`)
  await b1.waitFor(`!document.querySelector('[data-tab="bob"]') && !!document.querySelector('[data-tab="alice"]')`)
  step('closing a tab removes it')
  {
    const errors = [...b1.consoleErrors(), ...b2.consoleErrors()]
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b1.close()
  await b2.close()
  for (const name of ['alice', 'bob']) await op.call('POST', `/api/agents/${name}/hibernate`, { summary: false }).catch(() => {})
}
