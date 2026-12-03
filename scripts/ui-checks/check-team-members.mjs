// Teams: create a team, then choose members, the lead
// and roles in the Members modal; the 8-member limit; search and
// filter; a move from another team asks once; delete from the settings dialog.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (let i = 1; i <= 9; i++) await op.call('POST', '/api/agents', { name: `agent-${i}`, provider: 'fake', workingDirectory: workDir })
const b = await launch()
const step = (s) => console.log('✓', s)
const modal = '[data-testid=team-members-modal]'
const tick = (name) => `document.querySelector('${modal} input[data-agent="${name}"]').click()`
const visibleRows = `[...document.querySelectorAll('${modal} [data-member-row]')].map((r) => r.dataset.memberRow).join()`
const team = async (name) => (await op.call('GET', '/api/teams')).teams.find((t) => t.name === name)
async function openMembers(name) {
  await b.eval(`__click('button[aria-label="Team members ${name}"]')`)
  await b.waitFor(`!!document.querySelector('${modal} [data-member-row]')`)
}
async function saveMembers() {
  await b.eval(`__click('${modal} [data-testid=team-modal-save]')`)
}
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`document.body.innerText.includes('Unassigned')`)
  await b.eval(`__click('button[aria-label="New team"]')`)
  await b.waitFor(`!!document.querySelector('#team-name')`)
  await b.eval(`__fill(document.querySelector('#team-name'), 'dev'); __fill(document.querySelector('#team-description'), 'the devs')`)
  await b.eval(`__click('button[type=submit]', 'Create team')`)
  await b.waitFor(`!document.querySelector('#team-name') && !!document.querySelector('[data-team="dev"]')`)
  step('team dev created with no members')

  await openMembers('dev')
  if ((await b.eval(`document.querySelector('${modal} [data-testid=team-modal-save]').disabled`)) !== true) throw new Error('Save should wait for a change')
  for (let i = 1; i <= 8; i++) await b.eval(tick(`agent-${i}`))
  const ninth = await b.eval(
    `({ disabled: document.querySelector('${modal} input[data-agent="agent-9"]').disabled, count: document.querySelector('${modal} [data-testid=member-count]').textContent, note: !!document.querySelector('${modal} [data-testid=team-full]') })`,
  )
  if (!ninth.disabled || !ninth.note || ninth.count !== '(8 of 9)') throw new Error('8-member limit: ' + JSON.stringify(ninth))
  step(`8 members ticked, the 9th blocked with a note ${ninth.count}`)
  await b.eval(`document.querySelector('${modal} [data-lead="agent-1"]').click()`)
  await b.eval(
    `__fill(document.querySelector('${modal} [data-role="agent-2"]'), 'Backend'); __fill(document.querySelector('${modal} [data-role="agent-3"]'), '  ')`,
  )
  if (!(await b.eval(`document.querySelector('${modal} [data-role="agent-9"]').disabled && document.querySelector('${modal} [data-lead="agent-9"]').disabled`)))
    throw new Error("a non-member's role and star should be disabled")
  // Search matches the role; the filter shows members or the rest.
  await b.eval(`__fill(document.querySelector('${modal} input[aria-label="Search members"]'), 'backend')`)
  await b.waitFor(`${visibleRows} === 'agent-2'`)
  await b.eval(`__fill(document.querySelector('${modal} input[aria-label="Search members"]'), ''); __fill(document.querySelector('#member-filter'), 'out')`)
  await b.waitFor(`${visibleRows} === 'agent-9'`)
  await b.eval(`__fill(document.querySelector('#member-filter'), 'in')`)
  await b.waitFor(`document.querySelectorAll('${modal} [data-member-row]').length === 8`)
  await b.eval(`__fill(document.querySelector('#member-filter'), 'all')`)
  step('search finds a role; the filter shows not-in-team (1) and in-team (8)')
  await b.shot(`${out}-members.png`)
  await saveMembers()
  await b.waitFor(`!document.querySelector('${modal}')`)
  let dev = await team('dev')
  const roleOf = (t, name) => t.roles?.[t.members.find((m) => m.name === name)?.id]
  if (
    dev.agentIds.length !== 8 ||
    dev.members.find((m) => m.id === dev.leadAgentId)?.name !== 'agent-1' ||
    roleOf(dev, 'agent-2') !== 'Backend' ||
    Object.keys(dev.roles).length !== 1
  )
    throw new Error('members not saved as expected: ' + JSON.stringify(dev))
  await b.waitFor(`document.querySelector('[data-agent-card="agent-2"] [data-testid=role]')?.textContent === 'Backend'`)
  step('saved in one request: 8 members, agent-1 lead, agent-2 "Backend" (shown on its card), a blank role dropped')

  // Untick the lead and agent-2: the lead and that role go; agent-9 now fits.
  await openMembers('dev')
  await b.eval(`${tick('agent-1')}; ${tick('agent-2')}; ${tick('agent-9')}`)
  if (await b.eval(`document.querySelector('${modal} [data-lead="agent-1"]').getAttribute('aria-pressed') === 'true'`))
    throw new Error('unticking the lead should clear it')
  await saveMembers()
  await b.waitFor(`!document.querySelector('${modal}')`)
  dev = await team('dev')
  const names = dev.members.map((m) => m.name).sort()
  if (dev.agentIds.length !== 7 || names.includes('agent-1') || !names.includes('agent-9') || dev.leadAgentId || dev.roles)
    throw new Error('edit not saved as expected: ' + JSON.stringify(dev))
  await b.waitFor(`!document.querySelector('[data-agent-card="agent-2"] [data-testid=role]')`)
  step('unticked the lead and agent-2 (role dropped), added agent-9 → ' + names.join(','))

  // One team per agent: ticking agent-3 (in dev) for ops asks once, then moves it.
  await op.call('POST', '/api/teams', { name: 'ops' })
  await b.waitFor(`!!document.querySelector('button[aria-label="Team members ops"]')`)
  await openMembers('ops')
  const inDev = await b.eval(`document.querySelector('${modal} [data-member-row="agent-3"] [data-testid=in-team]')?.textContent`)
  if (inDev !== '(in dev)') throw new Error('agent-3 should be marked (in dev), got ' + inDev)
  await b.eval(`${tick('agent-3')}; ${tick('agent-1')}`)
  await saveMembers()
  await b.waitFor(`!!document.querySelector('${modal} [data-testid=confirm-move]')`)
  const ask = await b.eval(`document.querySelector('${modal} [data-testid=confirm-move]').innerText`)
  if (!ask.includes('agent-3 from dev') || ask.includes('agent-1 from')) throw new Error('move confirmation: ' + ask)
  if ((await team('ops')).agentIds.length) throw new Error('saved before the move was confirmed')
  await b.shot(`${out}-move.png`)
  await b.eval(`__click('${modal} [data-testid=confirm-move] button', 'Move')`)
  await b.waitFor(`!document.querySelector('${modal}')`)
  const opsNames = (await team('ops')).members.map((m) => m.name).sort()
  const devNames = (await team('dev')).members.map((m) => m.name)
  if (opsNames.join() !== 'agent-1,agent-3' || devNames.includes('agent-3')) throw new Error(`after the move: ops ${opsNames}, dev ${devNames}`)
  step('ticking an agent from another team asks once ("' + ask.split('?')[0] + '?"), then moves it in one save')

  // The Settings modal: summary strip, details (lead from the members), Delete; no memory or threshold.
  const settings = '[data-testid=team-settings-modal]'
  const stat = (k) => `document.querySelector('${settings} [data-stat=${k}]')?.textContent`
  await b.eval(`__click('button[aria-label="Team settings dev"]')`)
  await b.waitFor(`document.querySelector('#team-name')?.value === 'dev'`)
  const before = await b.eval(
    `[${stat('members')}, ${stat('lead')}, !!document.querySelector('#team-memory'), !!document.querySelector('#team-threshold-mode')].join()`,
  )
  if (before !== '6,None,false,false') throw new Error('summary strip or policy fields: ' + before)
  if (
    !(await b.eval(
      `!!document.querySelector('${settings} [data-testid=team-created]')?.textContent && !document.querySelector('${settings}').innerText.includes('Status')`,
    ))
  )
    throw new Error('created time missing, or a Status field shown')
  const leadOptions = await b.eval(`[...document.querySelectorAll('#team-lead option')].map((o) => o.textContent).join()`)
  if (leadOptions !== 'None,agent-4,agent-5,agent-6,agent-7,agent-8,agent-9') throw new Error('lead choices: ' + leadOptions)
  await b.eval(
    `__fill(document.querySelector('#team-description'), 'edited'); __fill(document.querySelector('#team-lead'), [...document.querySelectorAll('#team-lead option')].find((o) => o.textContent === 'agent-4').value)`,
  )
  await b.shot(`${out}-settings.png`)
  await b.eval(`__click('${settings} button[type=submit]', 'Save')`)
  await b.waitFor(`!document.querySelector('${settings}')`)
  dev = await team('dev')
  if (dev.description !== 'edited' || dev.members.find((m) => m.id === dev.leadAgentId)?.name !== 'agent-4')
    throw new Error('settings not saved: ' + JSON.stringify(dev))
  await b.waitFor(`!!document.querySelector('[data-agent-card="agent-4"] [title="Team lead"]')`)
  await b.eval(`__click('button[aria-label="Team settings dev"]')`)
  await b.waitFor(`${stat('lead')} === 'agent-4' && document.querySelector('#team-description')?.value === 'edited'`)
  await b.eval(`__click('${settings} button', 'Delete')`)
  await b.waitFor(`!!document.querySelector('${settings} [data-testid=confirm-delete]')`)
  await b.eval(`__click('${settings} [data-testid=confirm-delete] button', 'Delete team')`)
  await b.waitFor(`!document.querySelector('[data-team="dev"]')`)
  if (await team('dev')) throw new Error('team not deleted')
  step('the settings modal shows the summary, saves description and lead (from the members), reloads them, and deletes after its confirmation')
  // Delete is only in the Settings modal.
  await openMembers('ops')
  const membersDelete = await b.eval(`[...document.querySelectorAll('${modal} button')].some((x) => x.textContent.includes('Delete'))`)
  await b.eval(`__click('${modal} button', 'Cancel')`)
  if (membersDelete) throw new Error('Delete should only be in the settings modal')
  step('the Members modal has no Delete')
  await b.shot(`${out}-after.png`)
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
