// Light and dark themes: the Settings tab in the right drawer switches the
// theme, the choice survives a reload (per browser), the app chrome goes light
// while agent terminals stay dark, and the collapsed drawer rail has the tab too.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
await op.call('POST', '/api/teams', { name: 'dev' })
for (const name of ['alice', 'bob']) await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir })
await op.call('POST', '/api/agents/alice/wake', {})
const step = (s) => console.log('✓', s)
const theme = `document.documentElement.dataset.theme`
const bg = (sel) => `getComputedStyle(document.querySelector('${sel}')).backgroundColor`
const lum = (rgb) => {
  const [r, g, b] = rgb.match(/\d+/g).map(Number)
  return (r * 299 + g * 587 + b * 114) / 1000
}
const b = await launch(9333, ['--disable-webgl'])
async function expectTheme(t) {
  await b.waitFor(`${theme} === '${t}'`)
  // After a reload the terminal is drawn a moment after the card click; wait for it.
  await b.waitFor(`!!document.querySelector('[data-terminal-panel="alice"] .xterm-viewport')`, 10000)
  const page = lum(await b.eval(bg('body')))
  const term = await b.eval(bg('[data-terminal-panel="alice"] .xterm-viewport'))
  if (t === 'light' ? page < 200 : page > 60) throw new Error(`${t}: page background luminance ${page}`)
  if (lum(term) > 60) throw new Error(`${t}: terminal is not dark: ${term}`)
}
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`!!document.querySelector('[data-agent-card="alice"]')`)
  await b.eval(`document.querySelector('[data-agent-card="alice"]').click()`)
  await b.waitFor(`(document.querySelector('[data-terminal-panel="alice"] .xterm-rows')?.innerText ?? '').includes('fake-agent ready')`, 10000)
  await expectTheme('dark')
  step('dark by default')

  await b.eval(`document.querySelector('[data-panel-tab="settings"]').click()`)
  await b.waitFor(
    `!!document.querySelector('[data-testid=settings-panel]') && document.querySelector('[data-theme-option="dark"]').getAttribute('aria-checked') === 'true'`,
  )
  step('the Settings tab shows the theme choice with Dark selected')
  await b.shot(`${out}-dark.png`)

  await b.eval(`document.querySelector('[data-theme-option="light"]').click()`)
  await expectTheme('light')
  step('choosing Light turns the app light; the agent terminal stays dark')
  await b.shot(`${out}-light.png`)

  await b.goto(loginUrl.replace(/\/login\?.*/, '/'))
  await b.waitFor(`${theme} === 'light' && !!document.querySelector('[data-agent-card="alice"]')`)
  step('the choice survives a reload')

  await b.eval(`document.querySelector('[aria-label="Collapse panel"]').click()`)
  await b.waitFor(`!!document.querySelector('[data-right-panel="collapsed"] [data-panel-tab="settings"]')`)
  await b.shot(`${out}-light-collapsed.png`)
  await b.eval(`document.querySelector('[data-right-panel="collapsed"] [data-panel-tab="settings"]').click()`)
  await b.waitFor(`!!document.querySelector('[data-right-panel="expanded"] [data-testid=settings-panel]')`)
  step('the collapsed rail has a Settings icon that opens the tab')

  await b.eval(`document.querySelector('[data-theme-option="dark"]').click()`)
  await b.waitFor(`${theme} === 'dark' && localStorage.getItem('spinflip.theme') === null`)
  await b.eval(`document.querySelector('[data-agent-card="alice"]').click()`)
  await expectTheme('dark')
  step('choosing Dark switches back (and clears the saved choice)')
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
