// Layout and empty states: the header spans the sidebar and the
// terminal area but not the right panel, and is as high as the panel's tab bar;
// team groups carry an icon and a count pill; the selected team is a boxed
// header; the sidebar is navy in the dark theme; the active tab is set off by
// dividers; the terminal area and the Inbox, Team log and Schedules tabs show a
// large icon, a heading and a line of help while they are empty.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (const name of ['morpheus', 'neo', 'trinity']) await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir })
await op.call('POST', '/api/teams', { name: 'test-team', agentIds: ['morpheus', 'neo', 'trinity'], leadAgentId: 'morpheus' })
const step = (s) => console.log('✓', s)
const tab = (t) => `document.querySelector('[data-panel-tab="${t}"]')`
const heading = (testid) => `(document.querySelector('[data-testid=${testid}] h2')?.textContent ?? '')`
const dividers = `document.querySelectorAll('[data-right-panel] [data-testid=tab-divider]').length`
const b = await launch()
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`${heading('terminal-empty')} === "Open an agent's terminal" && ${heading('inbox-empty')} === 'No messages yet.'`)
  step('with nothing open, the terminal area and the Inbox show their empty states')

  const heights = await b.eval(
    `[document.querySelector('[data-testid=app-header]'), document.querySelector('[data-right-panel] [role=tablist]')].map((e) => e.getBoundingClientRect().height).join(',')`,
  )
  const [left, right] = heights.split(',').map(Number)
  if (left !== right) throw new Error(`header heights differ: header ${left}px, tab bar ${right}px`)
  const span = await b.eval(
    `(() => { const h = document.querySelector('[data-testid=app-header]').getBoundingClientRect(); const p = document.querySelector('[data-right-panel]').getBoundingClientRect(); const s = document.querySelector('aside').getBoundingClientRect(); return h.left === s.left && Math.round(h.right) === Math.round(p.left) && p.top === 0 })()`,
  )
  if (!span) throw new Error('the header should run from the sidebar to the right panel, which starts at the top')
  const icons = await b.eval(`[...document.querySelectorAll('[data-group]')].map((g) => !!g.querySelector('[data-testid=group-icon]')).join(',')`)
  if (icons !== 'true,true') throw new Error('group icons: ' + icons)
  if (!(await b.eval(`!!document.querySelector('[data-testid=terminal-art]')`))) throw new Error('no terminal illustration')
  step(`the header (${left}px, as high as the tab bar) spans the sidebar and terminal area; groups have icons; the empty terminal has its illustration`)

  // Deep Graphite: workspace #0d1117, sidebar and drawer #11161e, cards #171e28.
  const bgs = await b.eval(
    `[document.body, document.querySelector('aside'), document.querySelector('[data-right-panel]')].map((e) => getComputedStyle(e).backgroundColor).join(' | ')`,
  )
  if (bgs !== 'rgb(13, 17, 23) | rgb(17, 22, 30) | rgb(17, 22, 30)') throw new Error('workspace | sidebar | drawer backgrounds: ' + bgs)
  step('dark theme: workspace #0d1117, sidebar and drawer #11161e')

  if ((await b.eval(dividers)) !== 2) throw new Error(`Inbox active: ${await b.eval(dividers)} dividers (expected 2)`)
  await b.eval(`document.querySelector('[data-team="test-team"]').click()`)
  await b.waitFor(`!!document.querySelector('[data-group] [data-selected]') && !${tab('log')}.disabled`)
  await b.eval(`${tab('log')}.click()`)
  await b.waitFor(`${heading('team-log')} === 'No team activity yet.'`)
  if ((await b.eval(dividers)) !== 3) throw new Error(`Team log active: ${await b.eval(dividers)} dividers (expected 3)`)
  const box = await b.eval(`getComputedStyle(document.querySelector('[data-group] [data-selected]')).borderTopWidth`)
  if (box !== '1px') throw new Error('the selected team header has no border: ' + box)
  step('the selected team is boxed; the Team log tab shows its empty state; the active tab sits between dividers')
  // Clicking a team header also folds it; open it again to show the cards.
  if ((await b.eval(`document.querySelector('[data-team="test-team"]').getAttribute('aria-expanded')`)) === 'false') {
    await b.eval(`document.querySelector('[data-team="test-team"]').click()`)
  }
  await b.waitFor(`document.querySelectorAll('[data-group] [data-agent-card]').length === 3`)
  const selBg = await b.eval(`getComputedStyle(document.querySelector('[data-group] [data-selected]')).backgroundColor`)
  const cardBg = await b.eval(`getComputedStyle(document.querySelector('[data-agent-card]')).backgroundColor`)
  if (selBg !== 'rgb(20, 43, 66)' || cardBg !== 'rgb(23, 30, 40)') throw new Error(`selected team ${selBg}, card ${cardBg}`)
  step('the selected team is #142b42 and the cards #171e28')
  await b.shot(`${out}-team-log.png`)

  await b.eval(`${tab('schedules')}.click()`)
  await b.waitFor(`${heading('schedules-empty')} === 'No schedules yet.'`)
  step('the Schedules tab shows its empty state')

  // Light theme: its palette.
  await b.eval(`document.querySelector('[data-panel-tab="settings"]').click()`)
  await b.waitFor(`!!document.querySelector('[data-theme-option=light]')`)
  await b.eval(`document.querySelector('[data-theme-option=light]').click()`)
  await b.waitFor(`document.documentElement.dataset.theme === 'light'`)
  const light = await b.eval(
    `[document.body, document.querySelector('aside'), document.querySelector('[data-testid=app-header]'), document.querySelector('[data-agent-card]'), document.querySelector('[data-group] [data-selected]')].map((e) => getComputedStyle(e).backgroundColor).join(' | ')`,
  )
  const want = 'rgb(247, 249, 252) | rgb(238, 244, 250) | rgb(255, 255, 255) | rgb(255, 255, 255) | rgb(219, 233, 251)'
  if (light !== want) throw new Error(`light background | sidebar | header | card | selected team: ${light}`)
  const wake = await b.eval(
    `getComputedStyle([...document.querySelectorAll('[data-agent-card] button')].find((x) => x.textContent.trim() === 'Wake')).backgroundColor`,
  )
  if (wake !== 'rgb(47, 128, 237)') throw new Error('light Wake button ' + wake)
  step('light theme: background #f7f9fc, sidebar #eef4fa, header and cards white, selected team #dbe9fb, Wake #2f80ed')
  await b.eval(`document.querySelector('[data-panel-tab="schedules"]').click()`)
  await b.shot(`${out}-light.png`)
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
