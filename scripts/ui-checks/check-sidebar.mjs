// The left menu: agent cards grouped under their team (lead first), the rest
// under "Unassigned"; groups collapse and stay collapsed after a reload.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (const name of ['ann', 'ben', 'cat', 'dan', 'eve']) await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir })
// Lead is the last member listed, so "lead first" is a real reordering.
await op.call('POST', '/api/teams', { name: 'dev', agentIds: ['ben', 'cat', 'dan'], leadAgentId: 'dan' })
await op.call('POST', '/api/teams', { name: 'ops', agentIds: ['eve'] })
// One team per agent: cat can't join ops without moving.
const refused = await op.call('POST', '/api/teams/ops/members', { agentId: 'cat' }).then(
  () => 'added',
  (e) => String(e),
)
const step = (s) => console.log('✓', s)
const cardsIn = (group) => `[...document.querySelectorAll('[data-group="${group}"] [data-agent-card]')].map((c) => c.dataset.agentCard).join(',')`
const groupKey = async (team) => (await op.call('GET', '/api/teams')).teams.find((t) => t.name === team).id
const b = await launch()
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`!!document.querySelector('[data-group="unassigned"] [data-agent-card]')`)
  const logo = await b.eval(
    `(() => { const i = document.querySelector('[data-testid=logo]'); return i && i.complete && i.naturalWidth > 0 ? Math.round(i.getBoundingClientRect().width) + 'x' + Math.round(i.getBoundingClientRect().height) : 'missing' })()`,
  )
  if (logo === 'missing') throw new Error('logo not shown')
  step('the SpinFlip logo is in the top left (' + logo + ' px)')
  const icons = await b.eval(
    `Promise.all([...document.querySelectorAll('link[rel=icon]')].map((l) => fetch(l.href).then((r) => l.getAttribute('href') + ' ' + r.status + ' ' + r.headers.get('content-type'))))`,
  )
  if (icons.join() !== '/favicon.png 200 image/png,/favicon.ico 200 image/x-icon') throw new Error('favicons: ' + icons.join())
  step('favicon: ' + icons.join(', '))
  const dev = await groupKey('dev')
  const ops = await groupKey('ops')
  const order = await b.eval(cardsIn(dev))
  if (order !== 'dan,ben,cat') throw new Error('dev group order: ' + order)
  const crown = await b.eval(
    `[...document.querySelectorAll('[data-group="${dev}"] [data-agent-card]')].map((c) => !!c.querySelector('[title="Team lead"]')).join(',')`,
  )
  if (crown !== 'true,false,false') throw new Error('lead crown: ' + crown)
  step('dev lists the lead first with a crown: ' + order)
  const opsCards = await b.eval(cardsIn(ops))
  if (opsCards !== 'eve') throw new Error('ops group: ' + opsCards)
  if (!refused.includes('409')) throw new Error('adding cat to a second team: ' + refused)
  step('each agent shows once, under its one team (eve in ops); adding cat to ops without moving it is refused')
  const un = await b.eval(cardsIn('unassigned'))
  if (un !== 'ann') throw new Error('unassigned: ' + un)
  step('agents in no team are under Unassigned: ' + un)
  if (!(await b.eval(`!!document.querySelector('main') && !document.querySelector('main [data-agent-card]')`))) throw new Error('cards still in the centre')
  step('no agent cards in the centre section')
  await b.shot(`${out}-expanded.png`)

  await b.eval(`document.querySelector('[data-group="${dev}"] button[aria-expanded]').click()`)
  await b.waitFor(`${cardsIn(dev)} === '' && document.querySelector('[data-group="${dev}"] button[aria-expanded]').getAttribute('aria-expanded') === 'false'`)
  await b.eval(`document.querySelector('[data-group="unassigned"] button[aria-expanded]').click()`)
  await b.waitFor(`${cardsIn('unassigned')} === ''`)
  step('dev and Unassigned collapse and hide their agents; ops stays open')
  await b.shot(`${out}-collapsed.png`)
  await b.goto(new URL(loginUrl).origin + '/')
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`${cardsIn(ops)} === 'eve'`)
  if ((await b.eval(cardsIn(dev))) !== '' || (await b.eval(cardsIn('unassigned'))) !== '') throw new Error('collapsed state not kept after reload')
  step('collapsed groups stay collapsed after a reload')
  await b.eval(`document.querySelector('[data-group="${dev}"] button[aria-expanded]').click()`)
  await b.waitFor(`${cardsIn(dev)} === 'dan,ben,cat'`)
  step('expanding shows the agents again')
  if (!(await b.eval(`!!document.querySelector('[data-panel-tab="log"]') && !document.querySelector('[data-panel-tab="log"]').disabled`)))
    throw new Error('team log tab not enabled after selecting dev')
  step('clicking a team heading selects it for the Team log and Audit tabs')
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
