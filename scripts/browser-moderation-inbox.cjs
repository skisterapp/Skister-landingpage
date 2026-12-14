// Offline dashboard regression. Intercept every request, including Auth and all CDN assets.
const { chromium } = require('playwright')
const { createHash } = require('node:crypto')
const { join } = require('node:path')
const { existsSync } = require('node:fs')
const assert = require('node:assert/strict')
const root = join(__dirname, '..')
const output = process.argv[2]
const vendor = process.env.SK156_FONTAWESOME || join(root, 'assets/vendor/fontawesome')
const uid = n => createHash('sha256').update('synthetic-' + n).digest('hex').slice(0, 32)
  .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
const fixtures = Array.from({ length: 12 }, (_, i) => ({
  id: uid(i), kind: i % 3 === 1 ? 'user' : 'message',
  status: ['pending','pending','under_review','resolved','dismissed','under_review'][i % 6],
  submitted_at: new Date(Date.UTC(2026, 11, 14, 14, 42 - i * 47)).toISOString(),
}))
const session = { access_token: 'fixture-only', user: { id: uid(20) } }
const supabase = `window.supabase={createClient:()=>({auth:{
  getSession:async()=>({data:{session:${JSON.stringify(session)}}}),
  onAuthStateChange(fn){window.changeSession=fn},signOut:async()=>window.changeSession('SIGNED_OUT', null)
}})}`
const start = { actor: uid(20), decision: 'start_review', changed_at: '2026-12-14T14:50:00Z' }
async function run() {
  const browser = await chromium.launch({ args: ['--disable-background-networking'] })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const actions = []
    let deny = false
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }
    await page.route('**/*', route => {
      const req = route.request()
      const url = new URL(req.url())
      const path = url.pathname
      if (url.hostname === 'local.invalid' && ['/resort-admin.html','/assets/resort-admin.css','/assets/resort-admin.js',
        '/assets/report-inbox.js','/assets/report-inbox.css','/assets/skister-mark.png'].includes(path)) {
        return route.fulfill({ path: join(root, path) })
      }
      if (path.includes('/font-awesome/')) {
        const file = join(vendor, ...path.split('/').slice(-2))
        if (existsSync(file)) return route.fulfill({ path: file })
      }
      if (path.includes('supabase-js')) return route.fulfill({ contentType: 'text/javascript', body: supabase })
      if (req.method() === 'OPTIONS') return route.fulfill({ headers: cors })
      const json = (data, status = 200) => route.fulfill({ status, headers: cors, json: data })
      if (path.endsWith('/landing-cms/me')) return json({ role: 'admin', userId: uid(20), email: 'reviewer@example.invalid' })
      if (!path.endsWith('/landing-cms/report-inbox')) return route.abort()
      assert.equal(req.headers().authorization, 'Bearer fixture-only')
      assert.equal(req.method(), 'POST')
      if (deny) return json({ error: 'Access denied' }, 403)
      const body = req.postDataJSON()
      if (body.action === 'list') {
        const rows = fixtures.filter(r => !body.status || r.status === body.status)
        const offset = body.cursor ? rows.findIndex(r => r.id === body.cursor && r.submitted_at === body.before) + 1 : 0
        return json({ items: rows.slice(offset, offset + 10), more: rows.length > offset + 10 })
      }
      const row = fixtures.find(r => r.id === body.id)
      if (body.action === 'decide') {
        actions.push(body)
        if (actions.length > 1) return json({ error: 'Case changed' }, 409)
        row.status = 'under_review'
        return json({ status: row.status, version: 2 })
      }
      assert.equal(body.action, 'detail')
      const history = [{ decision: 'submitted', changed_at: row.submitted_at }]
      if (row.status === 'under_review') history.unshift(start)
      return json({ ...row, version: history.length, history, target_id: uid(21), reporter_id: uid(22),
        report_id: uid(23), message_id: row.kind === 'message' ? uid(24) : null,
        reason: row.kind === 'message' ? 'Repeated requests to pay outside the app after I declined.' : '<img src=x onerror=alert(1)>',
        message: 'Can you send the deposit directly? I can hold the skis until tomorrow.' })
    })
    await page.goto('https://local.invalid/resort-admin.html#reports')
    const rows = page.locator('.ri-row')
    const panel = page.locator('.ri-detail')
    const button = name => page.getByRole('button', { name, exact: true })
    await rows.first().waitFor()
    assert.equal(await rows.count(), 10)
    await page.evaluate(() => document.fonts.ready)
    const shot = name => output && page.screenshot({ path: join(output, name + '.png'), fullPage: true })
    await shot('inbox')
    await button('Next').click()
    await page.getByText('Page 2').waitFor()
    assert.equal(await rows.count(), 2)
    await button('Previous').click()
    await page.getByText('Page 1').waitFor()
    await button('Pending').click()
    await rows.first().waitFor()
    assert.equal(await rows.count(), 4)
    console.log('PASS CMS session, status filter and cursor pagination')
    await rows.nth(1).click()
    await panel.getByText('<img src=x onerror=alert(1)>').waitFor()
    assert.equal(await panel.locator('img').count(), 0)
    await button('Close case').click()
    assert.equal(await panel.textContent(), '')
    await rows.first().click()
    await button('Start review').evaluate(btn => { btn.click(); btn.click() })
    await page.getByText('Case updated to Under Review.').waitFor()
    assert.deepEqual(actions, [{ action: 'decide', id: uid(0), version: 1, decision: 'start_review' }])
    await button('Under Review').click()
    await rows.first().click()
    await panel.getByText('Review started').waitFor()
    await panel.locator('select').selectOption('insufficient_evidence')
    await shot('case-review')
    console.log('PASS escaped evidence, detail clearing, versioned review and audit display')
    await button('Save decision').click()
    await page.getByText(/This case changed/).waitFor()
    assert.equal(actions[1].version, 2)
    assert.equal(await panel.textContent(), '')
    deny = true
    await button('Refresh').click()
    await page.getByText(/need reviewer approval/).waitFor()
    assert.equal(await rows.count(), 0)
    console.log('PASS stale and denied responses clear private content')
    deny = false
    await button('Refresh').click()
    await rows.first().click()
    await panel.waitFor()
    await page.locator('[data-page="settings"]').click()
    assert.equal(await panel.count(), 0)
    await button('Report inbox').click()
    await rows.first().click()
    await panel.waitFor()
    console.log('PASS page navigation clears prior evidence and double submit sends one request')
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
    await button('Sign out').click()
    await page.locator('#login-view').waitFor()
    assert.equal(await page.locator('#content').textContent(), '')
    assert.deepEqual(errors, [])
    console.log('PASS narrow layout, session teardown and no uncaught browser errors')
  } finally { await browser.close() }
}
run().catch(e => { console.error(e); process.exitCode = 1 })
