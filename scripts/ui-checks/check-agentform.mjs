// The agent dialog in three steps: Next checks each step (name
// rules, a taken name, a directory), Back and the stepper keep every value, a
// later step can't be skipped to, and the team selected in the sidebar is
// offered. Edit opens any step, saves from
// step 3, moves the agent to another team, takes it out, and opens the step of
// a field the server refused. Screenshots of each step in both themes, and at
// phone width.
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
await op.call('POST', '/api/agents', { name: 'mo', provider: 'fake', workingDirectory: workDir })
await op.call('POST', '/api/teams', { name: 'dev', agentIds: ['mo'], leadAgentId: 'mo' })
await op.call('POST', '/api/teams', { name: 'ops' })
const step = (s) => console.log('✓', s)
const D = '[data-testid=agent-dialog]'
const stepBtn = (n) => `document.querySelector('${D} [data-step="${n}"]')`
const errors = () => `[...document.querySelectorAll('${D} [data-testid=field-error]')].map((x) => x.textContent).join(' | ')`
const value = (sel) => `document.querySelector('${sel}')?.value`
const next = `document.querySelector('[data-testid=agent-next]').click()`
const team = async (name) => (await op.call('GET', '/api/teams')).teams.find((t) => t.name === name)

const b = await launch()
async function shots(name) {
  for (const theme of ['dark', 'light']) {
    await b.eval(`document.documentElement.dataset.theme = '${theme}'`)
    await b.shot(`${out}-${name}-${theme}.png`)
  }
  await b.eval(`document.documentElement.dataset.theme = 'dark'`)
}
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`!!document.querySelector('[data-team="dev"]')`)
  // Select dev in the sidebar: the new agent is offered to it.
  // Clicking the header also folds or unfolds the group; leave it open so nina's card shows.
  await b.eval(`document.querySelector('[data-team="dev"]').click()`)
  if ((await b.eval(`document.querySelector('[data-team="dev"]').getAttribute('aria-expanded')`)) === 'false')
    await b.eval(`document.querySelector('[data-team="dev"]').click()`)
  await b.eval(`__click('button[aria-label="New agent"]')`)
  await b.waitFor(`!!document.querySelector('#agent-name') && document.querySelectorAll('#agent-provider option').length > 0`)
  const start = await b.eval(
    `[${stepBtn(1)}.dataset.state, ${stepBtn(2)}.disabled, ${stepBtn(3)}.disabled, !!document.querySelector('${D} [data-testid=about-step]'), !!document.querySelector('[data-testid=agent-back]'), document.querySelector('${D} h2').textContent].join()`,
  )
  if (start !== 'active,true,true,true,false,New Agent') throw new Error('first step: ' + start)
  step('New Agent opens on step 1 with its About panel; steps 2 and 3 can’t be opened yet; no Back')

  // Step 1 checks the name before Next.
  for (const [name, want] of [
    ['', 'Enter a name.'],
    ['Bad_Name', 'Use 1–32 lowercase letters'],
    ['human', 'is reserved'],
    ['mo', 'An agent named mo already exists.'],
  ]) {
    await b.eval(`__fill(document.querySelector('#agent-name'), ${JSON.stringify(name)})`)
    await b.eval(next)
    await b.waitFor(`(${errors()}).includes(${JSON.stringify(want)})`)
    if (!(await b.eval(`!!document.querySelector('${D} [data-testid=agent-step-1]')`))) throw new Error('Next left step 1 with ' + name)
  }
  step('Next stays on step 1 for an empty, invalid, reserved or taken name, with the reason under the field')

  await b.eval(`__fill(document.querySelector('#agent-name'), 'nina'); __fill(document.querySelector('#agent-label'), 'Nina N.')`)
  if ((await b.eval(value('#agent-team'))) !== (await team('dev')).id) throw new Error('the sidebar team is not preselected')
  await b.waitFor(`!(${errors()})`)
  await shots('step1')
  step('the sidebar team dev is preselected; the errors clear once the name is valid')

  // Step 2: the directory.
  await b.eval(next)
  await b.waitFor(`!!document.querySelector('#agent-dir') && ${stepBtn(1)}.dataset.state === 'done'`)
  if (!(await b.eval(`!!document.querySelector('${D} [data-testid=about-step]') && !!document.querySelector('${D} .h-72')`)))
    throw new Error('step 2 lacks its About panel or the open folder browser')
  // The browser opens on the home folder and fills it in.
  await b.waitFor(`!!${value('#agent-dir')}`)
  await b.eval(`__fill(document.querySelector('#agent-dir'), '')`)
  await b.eval(next)
  await b.waitFor(`(${errors()}).includes('Choose a working directory.')`)
  await b.eval(`__fill(document.querySelector('#agent-dir'), 'work')`)
  await b.eval(next)
  await b.waitFor(`(${errors()}).includes('absolute path')`)
  await b.eval(`__fill(document.querySelector('#agent-dir'), ${JSON.stringify(workDir)})`)
  await b.waitFor(`!(${errors()})`)
  step('step 2 opens with the folder browser; Next needs an absolute path')

  // The folder browser's buttons sit inside the dialog's form: each must act in the
  // browser, not submit the form (which used to move on, or save and close when editing).
  const pickerClicks = async (where) => {
    const P = `${D} .h-72`
    const onStep2 = `!!document.querySelector('${D} [data-testid=agent-step-2]')`
    await b.waitFor(`!!document.querySelector('${P} button[title="Home directory"]')`)
    const types = await b.eval(`[...document.querySelectorAll('${P} button')].filter((x) => x.type !== 'button').length`)
    if (types) throw new Error(`${where}: ${types} folder browser button(s) would submit the form`)
    await b.eval(`document.querySelector('${P} button[title="Home directory"]').click()`)
    const home = (await op.call('GET', '/api/browse')).path
    await b.waitFor(`${onStep2} && ${value('#agent-dir')} === ${JSON.stringify(home)} && !document.querySelector('${P} .animate-spin')`)
    // The rest needs a folder in the home directory (the server lists the real one).
    const first = await b.eval(`document.querySelector('${P} button[aria-label^="Expand "]')?.getAttribute('aria-label').slice(7) ?? ''`)
    if (first) {
      await b.eval(`document.querySelector('${P} button[aria-label="Expand ${first}"]').click()`)
      await b.waitFor(`${onStep2} && document.querySelector('${P} button[aria-label="Collapse ${first}"]')?.getAttribute('aria-expanded') === 'true'`)
      await b.eval(`document.querySelector('${P} button[aria-label="Collapse ${first}"]').parentElement.click()`)
      await b.waitFor(`${onStep2} && (${value('#agent-dir')} ?? '').endsWith('/${first}')`)
    }
    return first
  }
  const first = await pickerClicks('new agent')
  await b.eval(`__fill(document.querySelector('#agent-dir'), ${JSON.stringify(workDir)})`)
  step(`clicks in the folder browser stay on step 2${first ? ' (expanding and choosing a folder too)' : ''}`)

  // Back keeps everything; the stepper reopens step 2; step 3 isn't reachable yet.
  await b.eval(`document.querySelector('[data-testid=agent-back]').click()`)
  await b.waitFor(`!!document.querySelector('#agent-name')`)
  const kept = await b.eval(
    `[${value('#agent-name')}, ${value('#agent-label')}, document.querySelector('#agent-team').selectedOptions[0].textContent, ${stepBtn(2)}.disabled, ${stepBtn(3)}.disabled].join()`,
  )
  if (kept !== 'nina,Nina N.,dev,false,true') throw new Error('after Back: ' + kept)
  await b.eval(`${stepBtn(2)}.click()`)
  await b.waitFor(`${value('#agent-dir')} === ${JSON.stringify(workDir)}`)
  await shots('step2')
  step('Back keeps the name, label and team; the stepper reopens step 2 with its path; step 3 stays closed')

  // Step 3: the prompt and the context policy; then create.
  await b.eval(next)
  await b.waitFor(`!!document.querySelector('#agent-start')`)
  const s3 = await b.eval(
    `[${stepBtn(1)}.dataset.state, ${stepBtn(2)}.dataset.state, ${stepBtn(3)}.dataset.state, document.querySelector('#agent-start').value.includes('\${agentName}'), !!document.querySelector('#agent-memory'), !!document.querySelector('#agent-threshold-mode'), document.querySelector('[data-testid=agent-save]').textContent].join()`,
  )
  if (s3 !== 'done,done,active,true,true,true,Create Agent') throw new Error('step 3: ' + s3)
  await shots('step3')
  await b.eval(`document.querySelector('[data-testid=agent-save]').click()`)
  await b.waitFor(`!document.querySelector('${D}') && !!document.querySelector('[data-agent-card="nina"]')`)
  const nina = await op.call('GET', '/api/agents/nina')
  let dev = await team('dev')
  if (nina.label !== 'Nina N.' || nina.workingDirectory !== workDir || !dev.agentIds.includes(nina.id))
    throw new Error('created: ' + JSON.stringify({ nina, dev }))
  step('step 3 marks 1 and 2 done and pre-fills the prompt; Create Agent made nina in dev')

  // Edit: any step opens; Save works from step 3.
  const edit = async () => {
    await b.eval(`__click('[data-agent-card="nina"] button', 'Edit')`)
    await b.waitFor(`${value('#agent-name')} === 'nina'`)
  }
  await edit()
  const e1 = await b.eval(
    `[${stepBtn(2)}.disabled, ${stepBtn(3)}.disabled, !!document.querySelector('[data-testid=agent-next]'), document.querySelector('${D} h2').textContent].join()`,
  )
  if (e1 !== 'false,false,false,Edit nina') throw new Error('edit opened with ' + e1)
  await b.eval(`${stepBtn(3)}.click()`)
  await b.waitFor(`!!document.querySelector('#agent-start')`)
  await b.eval(`__fill(document.querySelector('#agent-start'), 'hi \${agentName}')`)
  await b.eval(`document.querySelector('[data-testid=agent-save]').click()`)
  await b.waitFor(`!document.querySelector('${D}')`)
  if ((await op.call('GET', '/api/agents/nina')).startPrompt !== 'hi ${agentName}') throw new Error('the prompt was not saved from step 3')
  step('Edit opens any step from the stepper, has no Next, and saves from step 3')

  // Edit: move to ops, then take it out of every team.
  await edit()
  await b.eval(`__fill(document.querySelector('#agent-team'), '${(await team('ops')).id}')`)
  await b.waitFor(`(document.querySelector('[data-testid=team-move-note]')?.textContent ?? '').includes('moves nina out of dev')`)
  await b.eval(`document.querySelector('[data-testid=agent-save]').click()`)
  await b.waitFor(`!document.querySelector('${D}')`)
  dev = await team('dev')
  let ops = await team('ops')
  if (dev.agentIds.includes(nina.id) || !ops.agentIds.includes(nina.id)) throw new Error('move: ' + JSON.stringify({ dev, ops }))
  await edit()
  await b.eval(`__fill(document.querySelector('#agent-team'), '')`)
  await b.waitFor(`(document.querySelector('[data-testid=team-move-note]')?.textContent ?? '').includes('takes nina out of ops')`)
  await b.eval(`document.querySelector('[data-testid=agent-save]').click()`)
  await b.waitFor(`!document.querySelector('${D}')`)
  ops = await team('ops')
  if (ops.agentIds.includes(nina.id) || (await op.call('GET', '/api/agents/nina')).teamId) throw new Error('still in ops')
  step('Edit moves nina to ops (saying so first), then None takes it out of the team')

  // A field the server refuses opens the step that holds it.
  await edit()
  await b.eval(`${stepBtn(2)}.click()`)
  await b.waitFor(`!!document.querySelector('#agent-dir')`)
  await b.eval(`__fill(document.querySelector('#agent-dir'), '/nonexistent-sf-dir')`)
  await b.eval(`${stepBtn(3)}.click()`)
  await b.waitFor(`!!document.querySelector('#agent-start')`)
  await b.eval(`document.querySelector('[data-testid=agent-save]').click()`)
  await b.waitFor(
    `!!document.querySelector('${D} [data-testid=agent-step-2]') && (document.querySelector('${D} [role=alert]')?.textContent ?? '').includes('not an existing directory')`,
  )
  step('a directory the server refuses brings Save back to step 2 with the reason')
  await b.eval(`__click('${D} button', 'Browse')`)
  await pickerClicks('edit')
  if ((await op.call('GET', '/api/agents/nina')).workingDirectory !== workDir) throw new Error('a folder browser click saved the agent')
  step('editing: clicks in the folder browser keep the dialog open and save nothing')
  await b.eval(`__click('${D} footer button', 'Cancel')`)
  await b.waitFor(`!document.querySelector('${D}')`)

  // Phone width: the steps stack and nothing scrolls sideways.
  await b.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await b.eval(`__click('button[aria-label="New agent"]')`)
  await b.waitFor(`!!document.querySelector('#agent-name')`)
  const fits = await b.eval(
    `(() => { const f = document.querySelector('${D} form'); return f.scrollWidth <= f.clientWidth && f.getBoundingClientRect().right <= innerWidth })()`,
  )
  await b.shot(`${out}-phone.png`)
  if (!fits) throw new Error('the dialog scrolls sideways at phone width')
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false })
  step('at phone width the dialog fits without sideways scrolling')

  {
    const errs = b.consoleErrors()
    console.log('console errors:', errs)
    if (errs.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
