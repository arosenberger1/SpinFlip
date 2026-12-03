import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator, writeTestPng } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const AVATAR = writeTestPng(`${out}-avatar.png`, 400, 200) // not square, so the crop is exercised
const op = await operator(loginUrl)
const b = await launch()
const step = (s) => console.log('✓', s)
const card = (name) => `document.querySelector('[data-agent-card="${name}"]')`
const status = (name) => `${card(name)}?.querySelector('[data-testid=status]')?.dataset.status`
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`!!document.querySelector('button[aria-label="New agent"]')`)
  await b.eval(`__click('button[aria-label="New agent"]')`)
  await b.waitFor(`!!document.querySelector('#agent-name') && document.querySelectorAll('#agent-provider option').length > 1`)
  console.log('  providers offered:', await b.eval(`[...document.querySelectorAll('#agent-provider option')].map(o => o.value).join(',')`))
  await b.eval(`__fill(document.querySelector('#agent-name'), 'alice'); __fill(document.querySelector('#agent-provider'), 'fake')`)
  // Upload the avatar through the real file input.
  const { root } = await b.send('DOM.getDocument', { depth: -1 })
  const { nodeId } = await b.send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-testid=avatar-file]' })
  await b.send('DOM.setFileInputFiles', { nodeId, files: [AVATAR] })
  await b.waitFor(`!!document.querySelector('[role=dialog] img[src^="blob:"]')`)
  await b.shot(`${out}-form.png`)
  // The steps: identity, then the working directory, then the start prompt.
  await b.eval(`document.querySelector('[data-testid=agent-next]').click()`)
  await b.waitFor(`!!document.querySelector('#agent-dir')`)
  await b.eval(`__fill(document.querySelector('#agent-dir'), ${JSON.stringify(workDir)})`)
  await b.eval(`document.querySelector('[data-testid=agent-next]').click()`)
  await b.waitFor(`!!document.querySelector('#agent-start')`)
  const prefilled = await b.eval(`document.querySelector('#agent-start').value`)
  if (!prefilled.includes('never send as another agent') || !prefilled.includes('tmux send-keys')) throw new Error('start prompt not pre-filled: ' + prefilled)
  step('the New agent dialog pre-fills the default start prompt (its messaging rules)')
  await b.eval(`__fill(document.querySelector('#agent-start'), 'hello from \${agentName}')`)
  await b.eval(`__click('button[type=submit]', 'Create Agent')`)
  await b.waitFor(`!document.querySelector('[data-testid=agent-dialog]') && !!${card('alice')}`)
  const alice = await op.call('GET', '/api/agents/alice')
  const png = Buffer.from(await (await fetch(`${op.base}/api/agents/${alice.id}/avatar`, { headers: { Cookie: op.cookie } })).arrayBuffer())
  const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)]
  if (w !== 256 || h !== 256) throw new Error(`avatar is ${w}x${h}`)
  await b.waitFor(`!!${card('alice')}.querySelector('img')`)
  step(`created fake-provider agent with avatar (stored as ${alice.avatarFile}, ${w}×${h} PNG, shown on the card)`)

  const t0 = Date.now()
  await b.eval(`__click('[data-agent-card="alice"] button', 'Wake')`)
  await b.waitFor(`${status('alice')} === 'online'`, 15000)
  step(`wake → online in ${((Date.now() - t0) / 1000).toFixed(1)} s from the click`)
  await b.shot(`${out}-online.png`)

  // Hibernate with summary (memory is on by default): the fake agent saves a checkpoint, then it hibernates.
  await b.eval(`__click('[data-agent-card="alice"] button', 'Hibernate')`)
  await b.waitFor(`${status('alice')} === 'hibernated'`, 20000)
  const saved = (await op.call('GET', '/api/agents/alice/checkpoints')).checkpoints
  if (saved.length !== 1 || saved[0].reason !== 'hibernate') throw new Error('no hibernate checkpoint: ' + JSON.stringify(saved))
  step('Hibernate (with summary) → the fake agent saved a checkpoint → hibernated')

  await b.eval(`__click('[data-agent-card="alice"] button', 'Wake')`)
  await b.waitFor(`${status('alice')} === 'online'`, 15000)
  await b.eval(`__click('[data-agent-card="alice"] button[aria-label="More hibernate options"]')`)
  await b.waitFor(`[...${card('alice')}.querySelectorAll('button')].some((x) => x.textContent.trim() === 'Hibernate without summary')`)
  await b.shot(`${out}-hibernate-menu.png`)
  await b.eval(`__click('[data-agent-card="alice"] button', 'Hibernate without summary')`)
  await b.waitFor(`${status('alice')} === 'hibernated'`, 15000)
  if ((await op.call('GET', '/api/agents/alice/checkpoints')).checkpoints.length !== 1) throw new Error('the plain hibernate saved a checkpoint')
  step('the dropdown\'s "Hibernate without summary" hibernates straight away, with no checkpoint')

  await b.eval(`__click('[data-agent-card="alice"] button', 'Edit')`)
  await b.waitFor(`document.querySelector('#agent-name')?.value === 'alice'`)
  await b.eval(`__fill(document.querySelector('#agent-label'), 'Alice A.'); __fill(document.querySelector('#agent-model'), 'model-x')`)
  await b.eval(`__click('button[type=submit]', 'Save')`)
  await b.waitFor(`!document.querySelector('#agent-name') && ${card('alice')}.innerText.includes('Alice A.') && ${card('alice')}.innerText.includes('model-x')`)
  step('edited label and model; the card shows them')

  // Wake with a per-session directory override.
  await b.eval(`__click('[data-agent-card="alice"] button[aria-label="Wake in another directory"]')`)
  await b.waitFor(`!!document.querySelector('[aria-label="Working directory for this session"]')`)
  await b.eval(`__fill(document.querySelector('[aria-label="Working directory for this session"]'), '/nonexistent-dir')`)
  await b.eval(`__click('[data-agent-card="alice"] button', 'Wake')`)
  await b.waitFor(`document.body.innerText.includes('Could not wake alice')`)
  step('wake with a bad session directory shows the error toast')
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
