import { launch, PAGE_HELPERS } from './cdp.mjs'
const [loginUrl, , out] = process.argv.slice(2)
const url = new URL(loginUrl).origin + '/'
const b = await launch()
try {
  await b.goto(url)
  await b.waitFor(`document.body.innerText.includes('Not signed in')`)
  console.log('signed-out text:', JSON.stringify(await b.eval(`document.body.innerText.trim().slice(0, 140)`)))
  await b.shot(`${out}-signed-out.png`)
  await b.goto(loginUrl)
  await b.eval(PAGE_HELPERS)
  await b.waitFor(`document.body.innerText.includes('Unassigned') && document.body.innerText.includes('Inbox')`)
  console.log(
    'after login at:',
    await b.eval('location.pathname'),
    '| layout text:',
    JSON.stringify(await b.eval(`document.body.innerText.replace(/\\s+/g,' ').slice(0, 120)`)),
  )
  await b.shot(`${out}-layout.png`)
  {
    const errors = b.consoleErrors()
    console.log('console errors:', errors)
    if (errors.length) process.exitCode = 1
  }
} finally {
  await b.close()
}
