// Live status on the agent card: the agent's session pipes a status-line payload
// into bin/spinflip-statusline.mjs (as Claude/Cursor would); the card shows the
// reported model and a context bar, updates it, and drops it at hibernate.
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch, PAGE_HELPERS } from './cdp.mjs'
import { operator } from './seed.mjs'
const [loginUrl, workDir, out] = process.argv.slice(2)
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/spinflip-statusline.mjs')
const op = await operator(loginUrl)
await op.call('POST', '/api/agents', { name: 'alice', provider: 'fake', model: 'fake-default', workingDirectory: workDir })
await op.call('POST', '/api/agents/alice/wake', {})
const tmux = (...a) => execFileSync('tmux', ['-L', process.env.SPINFLIP_TMUX_SOCKET, ...a], { encoding: 'utf8' })
const report = (pct, model) => {
  const payload = JSON.stringify({
    model: { display_name: model },
    context_window: { used_percentage: pct, context_window_size: 200000, total_input_tokens: pct * 2000 },
  })
  tmux('send-keys', '-t', '=alice:', '-l', `!echo '${payload}' | node '${SCRIPT}'`)
  tmux('send-keys', '-t', '=alice:', 'Enter')
}
const step = (s) => console.log('✓', s)
const card = `document.querySelector('[data-agent-card="alice"]')`
const ctx = `${card}?.querySelector('[data-testid=context]')`
const b = await launch()
try {
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`${card}?.querySelector('[data-testid=model]')?.textContent.includes('fake-default') && !${ctx}`)
  step('before any report: the configured model, no context bar')
  report(41, 'Fake Model 1')
  await b.waitFor(`${ctx}?.textContent === '41%' && ${card}.querySelector('[data-testid=model]').textContent.includes('Fake Model 1')`, 10000)
  const bar = await b.eval(
    `(() => { const f = ${ctx}.querySelector('.h-full'); return f.className.includes('bg-emerald-500') + ' ' + f.style.width + ' ' + ${ctx}.title })()`,
  )
  if (!bar.startsWith('true 41%')) throw new Error('bar: ' + bar)
  step(`after a report: the reported model and a green 41% bar (${bar.split(' ').slice(2).join(' ')})`)
  await b.shot(`${out}-41.png`)
  report(91, 'Fake Model 1')
  await b.waitFor(`${ctx}?.textContent === '91%' && ${ctx}.querySelector('.h-full').className.includes('bg-red-500')`, 10000)
  step('a new report updates it: 91% and red')
  await b.shot(`${out}-91.png`)
  await op.call('POST', '/api/agents/alice/hibernate', { summary: false })
  await b.waitFor(`!${ctx} && ${card}.querySelector('[data-testid=model]').textContent.includes('fake-default')`, 10000)
  step('hibernate: the bar is gone and the configured model is back')
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
