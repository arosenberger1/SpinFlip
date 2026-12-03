// The team modals: the two team bar icons are
// always visible and don't fold the team; each opens its own modal with no tab
// strip; Delete is only in Settings; + Team creates a team in the Settings
// modal; members, a lead and a role are set in the Members modal. Each modal is
// captured in both themes.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (const name of ['ada', 'ben', 'cy']) await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir })
const step = (s) => console.log('✓', s)
const MODALS = { settings: '[data-testid=team-settings-modal]', members: '[data-testid=team-members-modal]' }
const ICON = { settings: 'Team settings', members: 'Team members' }
const b = await launch()
const open = async (kind, team) => {
  await b.eval(`__click('button[aria-label="${ICON[kind]} ${team}"]')`)
  await b.waitFor(`!!document.querySelector('${MODALS[kind]}')`)
}
const close = async (kind) => {
  await b.eval(`__click('${MODALS[kind]} button', 'Cancel')`)
  await b.waitFor(`!document.querySelector('${MODALS[kind]}')`)
}
const save = async (kind) => {
  await b.eval(`__click('${MODALS[kind]} [data-testid=team-modal-save]')`)
  await b.waitFor(`!document.querySelector('${MODALS[kind]}')`)
}
const team = async (name) => (await op.call('GET', '/api/teams')).teams.find((t) => t.name === name)
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`document.body.innerText.includes('Unassigned')`)

  // + Team opens the Settings modal in create mode: no summary, times, lead or Delete.
  await b.eval(`__click('button[aria-label="New team"]')`)
  await b.waitFor(`!!document.querySelector('${MODALS.settings} #team-name')`)
  const create = await b.eval(
    `(() => { const m = document.querySelector('${MODALS.settings}'); return [m.querySelector('h2').textContent, !!m.querySelector('[data-testid=team-summary]'), !!m.querySelector('#team-lead'), !!m.querySelector('[data-testid=team-created]'), [...m.querySelectorAll('button')].some((x) => x.textContent.includes('Delete'))].join() })()`,
  )
  if (create !== 'New team,false,false,false,false') throw new Error('create mode: ' + create)
  await b.eval(`__fill(document.querySelector('#team-name'), 'core'); __fill(document.querySelector('#team-description'), 'the core team')`)
  await b.eval(`__click('${MODALS.settings} button[type=submit]', 'Create team')`)
  await b.waitFor(`!document.querySelector('${MODALS.settings}') && !!document.querySelector('[data-team="core"]')`)
  step('+ Team opens the Settings modal in create mode (no summary, lead, times or Delete) and creates the team')

  // The icons: always visible, none on Unassigned, and clicking one doesn't fold or select the team.
  const icons = await b.eval(
    `[...document.querySelectorAll('[data-group="${(await team('core')).id}"] [data-testid=team-icons] button')].map((x) => x.getAttribute('aria-label') + ':' + getComputedStyle(x).opacity + ':' + getComputedStyle(x).visibility).join('|')`,
  )
  if (icons !== 'Team settings core:1:visible|Team members core:1:visible') throw new Error('team bar icons: ' + icons)
  if (await b.eval(`!!document.querySelector('[data-group=unassigned] [data-testid=team-icons]')`)) throw new Error('Unassigned should have no team icons')
  const expanded = await b.eval(`document.querySelector('[data-team="core"]').getAttribute('aria-expanded')`)
  await open('members', 'core')
  await close('members')
  if ((await b.eval(`document.querySelector('[data-team="core"]').getAttribute('aria-expanded')`)) !== expanded)
    throw new Error('an icon click folded the team')
  step('settings and members icons are visible without hover, absent on Unassigned, and leave the team open')

  // Members: two agents, a lead and a role.
  await open('members', 'core')
  await b.eval(
    `document.querySelector('${MODALS.members} input[data-agent="ada"]').click(); document.querySelector('${MODALS.members} input[data-agent="ben"]').click()`,
  )
  await b.eval(
    `document.querySelector('${MODALS.members} [data-lead="ada"]').click(); __fill(document.querySelector('${MODALS.members} [data-role="ben"]'), 'Reviewer')`,
  )
  await save('members')
  const core = await team('core')
  const id = (n) => core.members.find((m) => m.name === n)?.id
  if (core.agentIds.length !== 2 || core.leadAgentId !== id('ada') || core.roles?.[id('ben')] !== 'Reviewer')
    throw new Error('members: ' + JSON.stringify(core))
  await b.waitFor(`document.querySelector('[data-agent-card="ben"] [data-testid=role]')?.textContent === 'Reviewer'`)
  step('members ada (lead) and ben ("Reviewer") saved; the role shows on the card')

  // Each modal on its own: no Detail/Members tab strip; Delete only in Settings. Screenshots in both themes.
  for (const theme of ['dark', 'light']) {
    await b.eval(`document.querySelector('[data-panel-tab="settings"]').click()`)
    await b.waitFor(`!!document.querySelector('[data-theme-option=${theme}]')`)
    await b.eval(`document.querySelector('[data-theme-option=${theme}]').click()`)
    await b.waitFor(`document.documentElement.dataset.theme === '${theme}'`)
    for (const kind of ['settings', 'members']) {
      await open(kind, 'core')
      if (kind === 'settings') await b.waitFor(`document.querySelector('${MODALS.settings} [data-stat=lead]')?.textContent === 'ada'`)
      const shape = await b.eval(
        `(() => { const m = document.querySelector('${MODALS[kind]}'); const texts = [...m.querySelectorAll('button, [role=tab]')].map((x) => x.textContent.trim()); return { modals: document.querySelectorAll('[role=dialog]').length, tabStrip: ['Detail', 'Members'].every((t) => texts.includes(t)), del: texts.some((t) => t.includes('Delete')) } })()`,
      )
      if (shape.modals !== 1 || shape.tabStrip || shape.del !== (kind === 'settings')) throw new Error(`${kind} modal (${theme}): ${JSON.stringify(shape)}`)
      await b.shot(`${out}-${kind}-${theme}.png`)
      await close(kind)
    }
  }
  step('each modal opens alone, without a tab strip; only Settings has Delete; screenshots in dark and light')
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
