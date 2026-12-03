import { execFileSync } from 'node:child_process'
// Scheduled tasks: the Schedules tab in the right drawer. Create a
// weekly task in the dialog, check its row, switch it Disabled and Active
// again, Run now on a hibernated agent (it wakes with the task prompt and not
// its start prompt), open the history, edit, delete; the agent delete dialog
// warns about its tasks. Screenshots in both themes.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (const name of ['alice', 'bob']) {
  await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir, startPrompt: 'hello from ${agentName}' })
}
await op.call('POST', '/api/schedules', { name: 'bob weekly', agentId: 'bob', time: '18:00', days: ['fri'], timeZone: 'UTC', prompt: 'weekly summary' })
const step = (s) => console.log('✓', s)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const row = (n) => `document.querySelector('[data-schedule-row="${n}"]')`
const rowText = (n, testid) => `(${row(n)}?.querySelector('[data-testid=${testid}]')?.innerText ?? '')`
const tmuxPane = (name) =>
  execFileSync('tmux', ['-L', process.env.SPINFLIP_TMUX_SOCKET, 'capture-pane', '-p', '-t', `=${name}:`, '-S', '-'], { encoding: 'utf8' })

const b = await launch(9333, ['--disable-webgl'])
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`!!document.querySelector('[data-agent-card="alice"]')`)
  await b.eval(`document.querySelector('[data-panel-tab="schedules"]').click()`)
  await b.waitFor(`!!${row('bob weekly')}`)
  if (!(await b.eval(`${rowText('bob weekly', 'schedule-when')}.includes('bob · Fri at 18:00')`)))
    throw new Error('seeded row: ' + (await b.eval(rowText('bob weekly', 'schedule-when'))))
  step('the Schedules tab lists tasks (agent, days, time)')

  // Create a weekly task through the dialog.
  await b.eval(`document.querySelector('[data-testid=new-schedule]').click()`)
  await b.waitFor(`!!document.querySelector('[data-testid=schedule-form]')`)
  await b.eval(`__fill(document.querySelector('#schedule-name'), 'nightly report')`)
  await b.eval(
    `__fill(document.querySelector('#schedule-agent'), [...document.querySelectorAll('#schedule-agent option')].find((o) => o.textContent === 'alice').value)`,
  )
  await b.eval(`document.querySelector('[data-repeat="weekly"]').click()`)
  await b.waitFor(`!!document.querySelector('[data-day="mon"]')`)
  // Weekly starts on Mon–Fri: turn off Tue and Thu to leave Mon, Wed, Fri.
  for (const d of ['tue', 'thu']) await b.eval(`document.querySelector('[data-day="${d}"]').click()`)
  await b.eval(`__fill(document.querySelector('#schedule-time'), '09:00')`)
  await b.eval(`__fill(document.querySelector('#schedule-prompt'), 'scheduled task for \${agentName}')`)
  const zone = await b.eval(`document.querySelector('#schedule-zone').value`)
  if (zone !== (await b.eval(`Intl.DateTimeFormat().resolvedOptions().timeZone`))) throw new Error('zone not prefilled from the browser: ' + zone)
  await b.shot(`${out}-dialog.png`)
  await b.eval(`__click('button', 'Create task')`)
  await b.waitFor(`!document.querySelector('[data-testid=schedule-form]') && !!${row('nightly report')}`)
  const when = await b.eval(rowText('nightly report', 'schedule-when'))
  if (!when.includes('alice · Mon, Wed, Fri at 09:00')) throw new Error('row: ' + when)
  const next = await b.eval(rowText('nightly report', 'schedule-next'))
  if (!/^Next: (Mon|Wed|Fri)/.test(next)) throw new Error('next run: ' + next)
  const saved = await op.call('GET', '/api/schedules/nightly%20report')
  if (saved.days.join() !== 'mon,wed,fri' || saved.time !== '09:00' || !saved.enabled || saved.prompt !== 'scheduled task for ${agentName}')
    throw new Error('saved: ' + JSON.stringify(saved))
  step(`creating a weekly task in the dialog: zone prefilled (${zone}); row reads "${when}", "${next}"`)

  // Disabled and back.
  const sw = `${row('nightly report')}.querySelector('[data-testid=schedule-enabled]')`
  await b.eval(`${sw}.click()`)
  await b.waitFor(
    `${sw}.getAttribute('aria-checked') === 'false' && ${sw}.innerText.includes('Disabled') && ${rowText('nightly report', 'schedule-next')} === 'Next: —'`,
  )
  if ((await op.call('GET', '/api/schedules/nightly%20report')).enabled !== false) throw new Error('not disabled on the server')
  await b.eval(`${sw}.click()`)
  await b.waitFor(`${sw}.getAttribute('aria-checked') === 'true' && ${sw}.innerText.includes('Active')`)
  step('the switch reads Active / Disabled and saves it')

  // Run now on hibernated alice.
  await b.eval(`__click('[data-schedule-row="nightly report"] button', 'Run now')`)
  await b.waitFor(`${rowText('nightly report', 'schedule-last')}.includes('delivered')`, 20000)
  await b.waitFor(`document.querySelector('[data-agent-card="alice"] [data-testid=status]')?.dataset.status === 'online'`, 5000)
  const pane = tmuxPane('alice')
  if (!pane.includes('received: scheduled task for alice') || pane.includes('hello from')) throw new Error('pane: ' + pane.slice(-400))
  step('Run now wakes the hibernated agent with the task prompt (not its start prompt); the row shows "delivered"')

  await b.eval(`__click('[data-schedule-row="nightly report"] button', 'History')`)
  await b.waitFor(`!!${row('nightly report')}.querySelector('[data-testid=schedule-history] [data-run="delivered"]')`)
  if (!(await b.eval(`${row('nightly report')}.querySelector('[data-testid=schedule-history]').innerText.includes('Run now')`)))
    throw new Error('history trigger')
  step('History lists the run (delivered, Run now)')
  await b.shot(`${out}-dark.png`)
  await b.eval(`document.documentElement.dataset.theme = 'light'`)
  await sleep(300)
  await b.shot(`${out}-light.png`)
  await b.eval(`document.documentElement.dataset.theme = 'dark'`)

  // Edit.
  await b.eval(`__click('[data-schedule-row="nightly report"] button', 'Edit')`)
  await b.waitFor(
    `document.querySelector('#schedule-name')?.value === 'nightly report' && document.querySelector('[data-repeat="weekly"]').getAttribute('aria-checked') === 'true'`,
  )
  await b.eval(`__fill(document.querySelector('#schedule-time'), '10:30')`)
  await b.eval(`document.querySelector('[data-repeat="daily"]').click()`)
  await b.eval(`__click('[data-testid=schedule-form] button', 'Save')`)
  await b.waitFor(`${rowText('nightly report', 'schedule-when')}.includes('Every day at 10:30')`)
  step('editing changes the time and repeat (now "Every day at 10:30")')

  // Delete.
  await b.eval(`__click('[data-schedule-row="nightly report"] button', 'Edit')`)
  await b.waitFor(`!!document.querySelector('[data-testid=schedule-form]')`)
  await b.eval(`__click('[data-testid=schedule-form] button', 'Delete')`)
  await b.eval(`__click('[data-testid=schedule-form] button', 'Delete task')`)
  await b.waitFor(`!document.querySelector('[data-testid=schedule-form]') && !${row('nightly report')}`)
  step('deleting removes the task')

  // The agent delete dialog warns about bob's task.
  await b.eval(`__click('[data-agent-card="bob"] button', 'Edit')`)
  await b.waitFor(`!!document.querySelector('#agent-name')`)
  await b.eval(`__click('button', 'Delete')`)
  await b.waitFor(`(document.querySelector('[data-testid=agent-delete-warning]')?.innerText ?? '').includes('its 1 scheduled task is deleted too')`)
  step('deleting an agent warns how many scheduled tasks go with it')
  await b.eval(`__click('button', 'Cancel')`)

  await op.call('POST', '/api/agents/alice/hibernate', { summary: false }).catch(() => {})
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
