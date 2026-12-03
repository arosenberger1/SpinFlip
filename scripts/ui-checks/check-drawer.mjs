// The right drawer collapses to a bar of tab icons (Inbox keeps its unread
// badge); an icon expands the drawer on that tab; the state survives a reload.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
await op.call('POST', '/api/agents', { name: 'alice', provider: 'fake', workingDirectory: workDir })
await op.call('POST', '/api/teams', { name: 'dev', agentIds: ['alice'] })
for (let i = 0; i < 3; i++) await op.call('POST', '/api/messages', { to: 'human', subject: `note ${i}`, body: 'x' })
const step = (s) => console.log('✓', s)
const state = `document.querySelector('[data-right-panel]')?.dataset.rightPanel`
const tab = (t) => `document.querySelector('[data-panel-tab="${t}"]')`
const b = await launch()
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`${state} === 'expanded' && document.querySelector('[data-testid=unread-badge]')?.textContent === '3'`)
  const wide = await b.eval(`document.querySelector('[data-right-panel]').getBoundingClientRect().width`)
  await b.eval(`document.querySelector('button[aria-label="Collapse panel"]').click()`)
  await b.waitFor(`${state} === 'collapsed'`)
  const narrow = await b.eval(`document.querySelector('[data-right-panel]').getBoundingClientRect().width`)
  if (!(narrow < 60 && wide > 300)) throw new Error(`widths ${wide} → ${narrow}`)
  const icons = await b.eval(
    `[...document.querySelectorAll('[data-right-panel] [data-panel-tab]')].map((x) => x.dataset.panelTab + (x.textContent.trim() ? ':' + x.textContent.trim() : '')).join(',')`,
  )
  if (icons !== 'inbox:3,log,audit,schedules,memory,settings') throw new Error('collapsed bar: ' + icons)
  if (!(await b.eval(`${tab('log')}.disabled && ${tab('audit')}.disabled`))) throw new Error('team icons enabled with no team selected')
  step(`collapse shrinks the drawer (${Math.round(wide)}px → ${Math.round(narrow)}px) to icons only, Inbox badge 3; team icons off until a team is selected`)
  await b.shot(`${out}-collapsed.png`)

  await b.goto(new URL(loginUrl).origin + '/')
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`${state} === 'collapsed'`)
  step('collapsed state is kept after a reload')

  await b.eval(`document.querySelector('[data-team="dev"]').click()`)
  await b.waitFor(`!${tab('audit')}.disabled`)
  await b.eval(`${tab('audit')}.click()`)
  await b.waitFor(`${state} === 'expanded' && ${tab('audit')}.className.includes('border-blue-500')`)
  step('clicking the Audit icon expands the drawer on the Audit tab')
  await b.eval(`document.querySelector('button[aria-label="Collapse panel"]').click()`)
  await b.waitFor(`${state} === 'collapsed'`)
  await b.eval(`${tab('inbox')}.click()`)
  await b.waitFor(
    `${state} === 'expanded' && ${tab('inbox')}.className.includes('border-blue-500') && document.querySelectorAll('[data-testid=inbox-list] [data-message]').length === 3`,
  )
  step('clicking the Inbox icon expands the drawer on the inbox')
  await b.eval(`document.querySelector('button[aria-label="Collapse panel"]').click()`)
  await b.waitFor(`${state} === 'collapsed'`)
  await b.eval(`document.querySelector('button[aria-label="Expand panel"]').click()`)
  await b.waitFor(`${state} === 'expanded'`)
  step('the expand button reopens it')
  await b.shot(`${out}-expanded.png`)
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
