// Minimal headless-Chrome driver over the DevTools protocol, for the UI checks.
// Uses a throwaway profile; set CHROME to pick the browser binary (default google-chrome).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function launch(port = 9333, extraArgs = []) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-chrome-'))
  const proc = spawn(
    process.env.CHROME || 'google-chrome',
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--window-size=1600,1000',
      ...extraArgs,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  let targets
  for (let i = 0; i < 50; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      break
    } catch {
      await sleep(200)
    }
  }
  const page = targets.find((t) => t.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => ws.once('open', r))
  let id = 0
  const pending = new Map()
  const events = []
  ws.on('message', (d) => {
    const m = JSON.parse(d)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    } else if (m.method) events.push(m)
  })
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id
      pending.set(n, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)))
      ws.send(JSON.stringify({ id: n, method, params }))
    })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false })
  const api = {
    send,
    events,
    async goto(url) {
      await send('Page.navigate', { url })
      await sleep(1500)
    },
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
      return r.result.value
    },
    async waitFor(expr, ms = 8000) {
      const end = Date.now() + ms
      while (Date.now() < end) {
        if (await api.eval(expr).catch(() => false)) return true
        await sleep(150)
      }
      throw new Error(`timed out waiting for: ${expr}`)
    },
    async shot(file) {
      const r = await send('Page.captureScreenshot', { format: 'png' })
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'))
    },
    consoleErrors() {
      return events
        .filter((e) => e.method === 'Runtime.exceptionThrown' || (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error'))
        .map((e) => JSON.stringify(e.params).slice(0, 300))
    },
    async close() {
      ws.close()
      proc.kill('SIGTERM')
      await sleep(500)
      fs.rmSync(profile, { recursive: true, force: true })
    },
  }
  return api
}

// Helpers injected into the page: click by text, fill a React input.
export const PAGE_HELPERS = `
window.__q = (sel, text) => [...document.querySelectorAll(sel)].find((el) => !text || el.textContent.trim().includes(text));
window.__click = (sel, text) => { const el = __q(sel, text); if (!el) throw new Error('no element ' + sel + ' ' + (text||'')); el.click(); return true };
window.__fill = (el, value) => { const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true };
true`
