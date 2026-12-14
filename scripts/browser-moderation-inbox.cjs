// Offline dashboard regression. Intercept every request, including Auth and all CDN assets.
const { chromium } = require('playwright')
const { createHash } = require('node:crypto')
const { join, dirname } = require('node:path')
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
// Use the installed browser distribution, with no SDK or session stubs.
const sdkPackage = process.env.SK156_SUPABASE_PACKAGE || require.resolve('@supabase/supabase-js/package.json')
const sdk = join(dirname(sdkPackage), 'dist/umd/supabase.js')
console.log('Real Supabase JS', require(sdkPackage).version)
const user = { id: uid(20), email: 'reviewer@example.invalid', role: 'authenticated', aud: 'authenticated' }
const session = { access_token: 'fixture-only', refresh_token: 'fixture-refresh', token_type: 'bearer', expires_in: 3600, user }
const alternate = { ...user, id: uid(25), email: 'alternate@example.invalid' }
const proof = n => createHash('sha256').update('review-' + n).digest('hex')
const start = { actor: uid(20), decision: 'start_review', changed_at: '2026-12-14T14:50:00Z' }
async function run() {
  const browser = await chromium.launch({ args: ['--disable-background-networking'] })
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const actions = []
    let deny = false
    let logoutStatus = 204
    let logins = 0, logouts = 0, queues = 0, revision = 1
    let holdDetail
    let cmsRole = 'admin'
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }
    await page.context().route('**/*', async route => {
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
      if (path.includes('supabase-js')) return route.fulfill({ path: sdk })
      if (req.method() === 'OPTIONS') return route.fulfill({ headers: cors })
      const json = (data, status = 200) => route.fulfill({ status, headers: cors, json: data })
      if (path === '/auth/v1/token') {
        assert.equal(url.searchParams.get('grant_type'), 'password')
        const input = req.postDataJSON()
        if (![user.email, alternate.email].includes(input.email) || input.password !== 'fixture-password') {
          return json({ message: 'Invalid login' }, 400)
        }
        logins++
        return json(input.email === user.email ? session : { ...session, user: alternate, access_token: 'fixture-other' })
      }
      const other = req.headers().authorization === 'Bearer fixture-other'
      if (path === '/auth/v1/logout') {
        assert.ok(other || req.headers().authorization === 'Bearer fixture-only')
        assert.equal(url.searchParams.get('scope'), 'global')
        logouts++
        return logoutStatus === 204 ? route.fulfill({ status: 204, headers: cors }) : json({ message: 'Synthetic failure' }, logoutStatus)
      }
      if (path.endsWith('/landing-cms/me')) {
        const account = other ? alternate : user
        return json({ role: cmsRole, userId: account.id, email: account.email })
      }
      if (!path.endsWith('/landing-cms/report-inbox')) return route.abort()
      if (other) return json({ items: [], more: false })
      assert.equal(req.headers().authorization, 'Bearer fixture-only')
      assert.equal(req.method(), 'POST')
      if (deny) return json({ error: 'Access denied' }, 403)
      const body = req.postDataJSON()
      if (body.action === 'list') {
        queues++
        const rows = fixtures.filter(r => !body.status || r.status === body.status)
        const offset = body.cursor ? rows.findIndex(r => r.id === body.cursor && r.submitted_at === body.before) + 1 : 0
        return json({ items: rows.slice(offset, offset + 10), more: rows.length > offset + 10 })
      }
      const row = fixtures.find(r => r.id === body.id)
      if (body.action === 'decide') {
        actions.push(body)
        assert.equal(body.reviewToken, proof(revision))
        revision++
        if (actions.length === 2) return json({ error: 'Case changed' }, 409)
        row.status = actions.length === 1 ? 'under_review' : 'dismissed'
        return json({ status: row.status, version: actions.length === 1 ? 2 : 3 })
      }
      assert.equal(body.action, 'detail')
      if (holdDetail) {
        const pending = holdDetail
        holdDetail = null
        pending.started()
        await pending.release
      }
      const history = [{ decision: 'submitted', changed_at: row.submitted_at }]
      if (row.status === 'under_review') history.unshift(start)
      return json({ ...row, version: history.length, review_token: proof(revision), history, target_id: uid(21), reporter_id: uid(22),
        report_id: uid(23), message_id: row.kind === 'message' ? uid(24) : null,
        reason: row.kind === 'message' ? 'Repeated requests to pay outside the app after I declined.' : '<img src=x onerror=alert(1)>',
        message: revision >= 3 ? null : 'Can you send the deposit directly? I can hold the skis until tomorrow.' })
    })
    await page.goto('https://local.invalid/resort-admin.html#reports')
    const rows = page.locator('.ri-row')
    const panel = page.locator('.ri-detail')
    const button = name => page.getByRole('button', { name, exact: true })
    const login = async (password = 'fixture-password') => {
      await page.fill('#login-email', user.email)
      await page.fill('#login-password', password)
      await page.click('#login-btn')
    }
    const cleared = async target => {
      await target.waitForSelector('#login-view')
      for (const selector of ['#login-email', '#login-password']) assert.equal(await target.inputValue(selector), '')
      for (const selector of ['#content', '#user-bar', '#toast', '#page-title', '#topbar-actions', '#modal-title', '#modal-body', '#modal-footer']) {
        assert.equal(await target.textContent(selector), '', selector)
      }
      assert.equal(await target.evaluate(() => Object.keys(localStorage).some(k => k.endsWith('-auth-token'))), false)
    }
    await login()
    await rows.first().waitFor()
    assert.equal(await page.inputValue('#login-password'), '')
    await page.reload()
    await rows.first().waitFor()
    assert.equal(logins, 1)
    assert.equal(queues, 2)
    console.log('PASS actual Supabase password session and authorized reload restoration')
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
    assert.deepEqual(actions, [{ action: 'decide', id: uid(0), version: 1, decision: 'start_review', reviewToken: proof(1) }])
    await button('Under Review').click()
    await rows.first().click()
    await panel.getByText('Review started').waitFor()
    await panel.locator('select').selectOption('insufficient_evidence')
    await panel.getByRole('checkbox').check()
    await shot('case-review')
    console.log('PASS escaped evidence, detail clearing, versioned review and audit display')
    await button('Save decision').click()
    await page.getByText(/This case changed/).waitFor()
    assert.equal(actions[1].version, 2)
    assert.equal(await panel.textContent(), '')
    assert.equal(actions.length, 2)
    await button('Refresh').click()
    await rows.first().click()
    await panel.getByText('Message text unavailable').waitFor()
    const outcome = panel.locator('select')
    assert.equal(await outcome.inputValue(), '')
    assert.equal(await panel.getByRole('checkbox').isChecked(), false)
    await outcome.selectOption('insufficient_evidence')
    await button('Save decision').click()
    assert.equal(actions.length, 2)
    await panel.getByRole('checkbox').check()
    await button('Save decision').click()
    await page.getByText('Case updated to Dismissed.').waitFor()
    assert.equal(actions.length, 3)
    assert.notEqual(actions[1].reviewToken, actions[2].reviewToken)
    console.log('PASS conflict discards the old decision, requires a fresh detail and explicit confirmation')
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
    await page.getByText(/Server sign-out succeeded/).waitFor()
    await cleared(page)
    assert.equal(logouts, 1)
    await page.reload()
    await cleared(page)
    assert.equal(logins, 1)
    console.log('PASS narrow layout, successful server logout, credentials and confidential DOM cleared')

    await login()
    await rows.first().click()
    await panel.waitFor()
    const priorQueues = queues
    logoutStatus = 500
    await button('Sign out').click()
    await page.getByText(/could not be confirmed/).waitFor()
    await cleared(page)
    assert.equal(logouts, 2)
    await page.reload()
    await page.getByText(/could not be confirmed/).waitFor()
    await cleared(page)
    assert.equal(queues, priorQueues)
    await login('invalid')
    await page.getByText('Invalid login').waitFor()
    await page.reload()
    await cleared(page)
    assert.equal(queues, priorQueues)
    await login()
    await rows.first().waitFor()
    assert.equal(logins, 3)
    console.log('PASS HTTP 500 logout remains closed on reload and failed login, subsequent explicit login succeeds')

    // Another tab signs out with a case request in flight. Release the old
    // response after a new session opens, even if the request was cancelled.
    const peer = await page.context().newPage()
    await peer.goto('https://local.invalid/resort-admin.html#reports')
    await peer.waitForSelector('.ri-row')
    let release, started
    const began = new Promise(resolve => { started = resolve })
    holdDetail = { started, release: new Promise(resolve => { release = resolve }) }
    await rows.first().click()
    await began
    await peer.click('#logout-btn')
    await peer.getByText(/could not be confirmed/).waitFor()
    await cleared(peer)
    await cleared(page)
    await login()
    await rows.first().waitFor()
    release()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await panel.textContent(), '')
    assert.equal(await rows.count(), 10)
    console.log('PASS cross-tab sign-out and late case response cannot restore prior evidence after re-login')

    await rows.first().click()
    await panel.waitFor()
    await peer.fill('#login-email', alternate.email)
    await peer.fill('#login-password', 'fixture-password')
    await peer.click('#login-btn')
    await peer.getByText(alternate.email).waitFor()
    await page.waitForSelector('#login-view')
    assert.equal(await page.textContent('#content'), '')
    assert.equal(await page.textContent('#user-bar'), '')
    console.log('PASS a different authenticated account in a second tab clears the previous reviewer workspace')

    logoutStatus = 401
    await peer.click('#logout-btn')
    await peer.getByText(/could not be confirmed/).waitFor()
    await cleared(peer)
    await cleared(page)
    await peer.close()
    cmsRole = 'moderator'
    logoutStatus = 204
    const beforeDenied = queues
    await login()
    await page.getByText(/Admin access required/).waitFor()
    await cleared(page)
    assert.equal(queues, beforeDenied)
    assert.deepEqual(errors, [])
    console.log('PASS unconfirmed revocation remains truthful and non-admin login cannot open the queue')
  } finally { await browser.close() }
}
run().catch(e => { console.error(e); process.exitCode = 1 })
