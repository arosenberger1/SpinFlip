import { execFileSync } from 'node:child_process'
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const op = await operator(loginUrl)
for (const name of ['alice', 'bob', 'carol']) await op.call('POST', '/api/agents', { name, provider: 'fake', workingDirectory: workDir })
await op.call('POST', '/api/teams', { name: 'dev', agentIds: ['alice', 'bob', 'carol'] })
await op.call('POST', '/api/agents/alice/wake', {})
// 55 older messages in the operator's inbox, so "Load older" is needed.
for (let i = 0; i < 55; i++) await op.call('POST', '/api/messages', { to: 'human', subject: `old note ${i}`, body: 'x' })
const tmux = (...a) => execFileSync('tmux', ['-L', process.env.SPINFLIP_TMUX_SOCKET, ...a], { encoding: 'utf8' })
const step = (s) => console.log('✓', s)
const b = await launch()
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`document.querySelectorAll('[data-testid=inbox-list] [data-message]').length === 50`)
  await b.eval(`__click('button', 'Load older')`)
  await b.waitFor(`document.querySelectorAll('[data-testid=inbox-list] [data-message]').length === 55`)
  step('inbox loads 50, then "Load older" adds the remaining 5 (55)')
  // Mark them read via the API so the unread badge starts at 0... (the operator's own messages are unread to it)
  const unreadBefore = await b.eval(`document.querySelector('[data-testid=unread-badge]')?.textContent ?? '0'`)

  // Operator → team:dev from the compose form.
  await b.eval(`__click('button', 'Compose')`)
  await b.waitFor(`!!document.querySelector('#compose-to')`)
  await b.eval(
    `__fill(document.querySelector('#compose-to'), 'team:dev'); __fill(document.querySelector('#compose-subject'), 'kickoff'); __fill(document.querySelector('#compose-body'), 'hello team')`,
  )
  await b.eval(`__click('button[type=submit]', 'Send')`)
  await b.waitFor(`!document.querySelector('#compose-to')`)
  await b.eval(`document.querySelector('[data-team="dev"]').click()`)
  const log = (await op.call('GET', '/api/teams/dev/messages')).items.filter((m) => m.subject === 'kickoff')
  const to = log
    .map((m) => m.to)
    .sort()
    .join(',')
  if (to !== 'alice,bob,carol') throw new Error('team send reached: ' + to)
  step('operator → team:dev reached every member: ' + to)
  const alicePane = () => tmux('capture-pane', '-p', '-t', '=alice:')
  const end0 = Date.now() + 5000
  while (!alicePane().includes('received: [MESSAGE] From: human — kickoff')) {
    if (Date.now() > end0) throw new Error('no notice in alice pane')
    await new Promise((r) => setTimeout(r, 100))
  }
  step('the online member (alice) got the terminal notice')

  // An agent sends to human from inside its session; time until the badge goes up.
  const t0 = Date.now()
  tmux('send-keys', '-t', '=alice:', '-l', '!spinflip send human status all-good')
  tmux('send-keys', '-t', '=alice:', 'Enter')
  try {
    await b.waitFor(
      `document.querySelector('[data-testid=unread-badge]')?.textContent !== ${JSON.stringify(unreadBefore)} && document.querySelector('[data-testid=inbox-list]').innerText.includes('status')`,
      6000,
    )
  } catch (e) {
    console.log('DEBUG pane:\n' + alicePane().split('\n').filter(Boolean).slice(-8).join('\n'))
    console.log(
      'DEBUG api inbox top:',
      (await op.call('GET', '/api/messages/inbox?limit=3')).items.map((m) => m.from + ':' + m.subject),
    )
    console.log(
      'DEBUG badge:',
      await b.eval(`document.querySelector('[data-testid=unread-badge]')?.textContent`),
      'list head:',
      await b.eval(`document.querySelector('[data-testid=inbox-list]')?.innerText.slice(0, 200)`),
    )
    throw e
  }
  step(
    `alice's \`spinflip send human …\` showed in the inbox with the unread badge ${unreadBefore} → ${await b.eval(`document.querySelector('[data-testid=unread-badge]').textContent`)} in ${((Date.now() - t0) / 1000).toFixed(1)} s`,
  )
  await b.shot(`${out}-inbox.png`)

  // Open it: body shown, marked read.
  await b.eval(`[...document.querySelectorAll('[data-testid=inbox-list] [data-message]')].find(e => e.innerText.includes('status')).click()`)
  await b.waitFor(`document.querySelector('[data-testid=message-body]')?.textContent === 'all-good'`)
  step('opening the message shows its body (fetched only now)')
  await b.eval(`__fill(document.querySelector('textarea[aria-label=Reply]'), 'thanks alice'); __click('button[type=submit]', 'Reply')`)
  await b.waitFor(`document.body.innerText.includes('Reply sent.')`)
  const end1 = Date.now() + 5000
  while (!alicePane().includes('received: [MESSAGE] From: human — Re: status')) {
    if (Date.now() > end1) throw new Error('reply notice missing')
    await new Promise((r) => setTimeout(r, 100))
  }
  step('reply sent; alice got "Re: status"')
  await b.eval(`document.querySelector('[data-panel-tab=inbox]').click()`) // the tab returns to the list
  // Wait for the list to hold the row itself: the list can show before its rows load.
  await b.waitFor(`[...document.querySelectorAll('[data-testid=inbox-list] [data-message]')].some((e) => e.innerText.includes('status'))`)
  const statusRow = await b.eval(
    `[...document.querySelectorAll('[data-testid=inbox-list] [data-message]')].find(e => e.innerText.includes('status')).querySelector('[aria-label=unread]') === null`,
  )
  if (!statusRow) throw new Error('message still unread')
  step('the opened message is now read')

  // Team log and audit.
  await b.eval(`document.querySelector('[data-panel-tab=log]').click()`)
  await b.waitFor(`document.querySelectorAll('[data-testid=team-log] [data-log-message]').length === 3`)
  const order = await b.eval(`[...document.querySelectorAll('[data-testid=team-log] [data-log-message]')].map(e => e.innerText.split('\\n').pop())`)
  step('team log: ' + order.join(' | ') + ' (newest at the bottom)')
  await b.shot(`${out}-log.png`)
  await b.eval(`document.querySelector('[data-panel-tab=audit]').click()`)
  await b.waitFor(`document.querySelectorAll('[data-testid=audit-table] tbody tr').length >= 2`)
  const rows = await b.eval(
    `[...document.querySelectorAll('[data-testid=audit-table] tbody tr')].map(r => [...r.cells].slice(1).map(c => c.textContent).join(' ')).slice(0, 5)`,
  )
  step('audit: ' + rows.join(' | '))
  await b.shot(`${out}-audit.png`)
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
  await op.call('POST', '/api/agents/alice/hibernate', { summary: false }).catch(() => {})
}
