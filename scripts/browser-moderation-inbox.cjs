// Offline dashboard regression. Intercept every request, including Auth and all CDN assets.
const { chromium } = require('playwright')
const { createHash, randomUUID } = require('node:crypto')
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
assert.equal(require(sdkPackage).version, '2.119.2')
console.log('Real Supabase JS', require(sdkPackage).version)
const user = { id: uid(20), email: 'reviewer@example.invalid', role: 'authenticated', aud: 'authenticated' }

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
    const sessions = new Map()
    const rotations = new Map()
    let holdLogin, holdRefresh, holdLogout, rejectRefresh = false, rejectRequest = false
    const gate = () => {
      let start, release
      const started = new Promise(resolve => { start = resolve })
      const wait = new Promise(resolve => { release = resolve })
      return { started, release, start, wait }
    }
    const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url')
    const issue = async (req, account, sid = randomUUID()) => {
      const now = await req.frame().evaluate(() => Math.floor(Date.now() / 1000))
      const payload = { sub: account.id, session_id: sid, exp: now + 3600, iat: now }
      const access = [encode({ alg: 'HS256', typ: 'JWT' }), encode(payload), 'c3ludGhldGlj'].join('.')
      const session = { access_token: access, refresh_token: randomUUID(), token_type: 'bearer',
        expires_in: 3600, expires_at: payload.exp, user: account }
      sessions.set('Bearer ' + access, { account, sid })
      rotations.set(session.refresh_token, { account, sid })
      return session
    }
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
      if (path.includes('supabase-js')) {
        assert.equal(path, '/npm/@supabase/supabase-js@2.119.2/dist/umd/supabase.js')
        return route.fulfill({ path: sdk })
      }
      if (req.method() === 'OPTIONS') return route.fulfill({ headers: cors })
      const json = (data, status = 200) => route.fulfill({ status, headers: cors, json: data })
      if (path === '/auth/v1/token') {
        const input = req.postDataJSON()
        if (url.searchParams.get('grant_type') === 'refresh_token') {
          const prior = rotations.get(input.refresh_token)
          assert.ok(prior, 'unknown or already rotated refresh token')
          rotations.delete(input.refresh_token)
          const held = holdRefresh
          holdRefresh = null
          if (held) { held.start(); await held.wait }
          if (rejectRefresh) return json({ message: 'Expired session' }, 400)
          return json(await issue(req, prior.account, prior.sid))
        }
        assert.equal(url.searchParams.get('grant_type'), 'password')
        if (![user.email, alternate.email].includes(input.email) || input.password !== 'fixture-password') {
          return json({ message: 'Invalid login' }, 400)
        }
        logins++
        const held = holdLogin
        holdLogin = null
        if (held) { held.start(); await held.wait }
        return json(await issue(req, input.email === user.email ? user : alternate))
      }
      const account = sessions.get(req.headers().authorization)?.account
      if (path === '/auth/v1/logout') {
        assert.ok(account)
        assert.equal(url.searchParams.get('scope'), 'global')
        logouts++
        const held = holdLogout
        holdLogout = null
        if (held) { held.start(); await held.wait }
        return logoutStatus === 204 ? route.fulfill({ status: 204, headers: cors }) : json({ message: 'Synthetic failure' }, logoutStatus)
      }
      if (path.endsWith('/landing-cms/me')) {
        assert.ok(account)
        return json({ role: cmsRole, userId: account.id, email: account.email })
      }
      if (!path.endsWith('/landing-cms/report-inbox')) return route.abort()
      if (account === alternate) return json({ items: [], more: false })
      assert.equal(account, user)
      if (rejectRequest) return json({ error: 'Session expired' }, 401)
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
    cmsRole = 'admin'
    const url = 'https://local.invalid/resort-admin.html#reports'
    const storedIdentity = async target => {
      const access = await target.evaluate(() => {
        const key = Object.keys(localStorage).find(k => k.endsWith('-auth-token'))
        return key && JSON.parse(localStorage.getItem(key)).access_token
      })
      return sessions.get('Bearer ' + access)
    }
    const signIn = async (target, account) => {
      await target.fill('#login-email', account.email)
      await target.fill('#login-password', 'fixture-password')
      await target.click('#login-btn')
    }
    const signOut = async target => {
      await target.click('#logout-btn')
      await target.getByText(/Server sign-out succeeded/).waitFor()
      await cleared(target)
    }
    const secondTab = async () => {
      const tab = await context.newPage()
      tab.setDefaultTimeout(5000)
      tab.on('pageerror', e => errors.push(e.message))
      await tab.goto(url)
      return tab
    }
    const timeout = async promise => {
      let timer
      try {
        await Promise.race([promise, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Expected Auth or detail request')), 5000)
        })])
      } finally { clearTimeout(timer) }
    }
    const finish = async (gate, grant) => {
      const delivered = page.waitForResponse(r => r.url().includes('grant_type=' + grant))
      gate.release()
      await (await delivered).finished()
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    }

    // A login that started earlier must not commit after a newer password login.
    const newer = await secondTab()
    const first = holdLogin = gate()
    await login()
    await timeout(first.started)
    await signIn(newer, alternate)
    await newer.getByText(alternate.email).waitFor()
    const winner = await storedIdentity(newer)
    await finish(first, 'password')
    assert.deepEqual(await storedIdentity(page), winner)
    await page.waitForSelector('#login-view')
    assert.equal(await page.textContent('#content'), '')
    await signOut(newer)
    await newer.close()
    console.log('PASS overlapping password grants commit only the current login')

    await login()
    await rows.first().click()
    await panel.waitFor()
    const revocation = holdLogout = gate()
    await page.click('#logout-btn')
    await timeout(revocation.started)
    await cleared(page)
    await page.reload()
    await page.getByText(/could not be confirmed/).waitFor()
    await cleared(page)
    revocation.release()
    console.log('PASS reload while remote sign-out is pending keeps local access closed')

    for (const channel of [true, false]) {
      if (!channel) {
        await context.addInitScript(() => Object.defineProperty(window, 'BroadcastChannel', { value: undefined }))
        await page.reload()
      }
      assert.equal(await page.evaluate(() => !!window.BroadcastChannel), channel)
      for (const account of [alternate, user]) {
        const otherTab = await secondTab()
        await login()
        await rows.first().waitFor()
        const previous = await storedIdentity(page)
        const detail = gate()
        holdDetail = { started: detail.start, release: detail.wait }
        await rows.first().click()
        await timeout(detail.started)
        await signIn(otherTab, account)
        await otherTab.getByText(account.email).waitFor()
        const replacement = await storedIdentity(page)
        assert.notEqual(previous.sid, replacement.sid)
        assert.equal(replacement.account, account)
        await page.waitForSelector('#login-view')
        detail.release()
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        assert.equal(await page.textContent('#content'), '')
        assert.equal(await page.textContent('#user-bar'), '')
        await signOut(otherTab)
        await otherTab.close()
      }
      console.log('PASS delayed evidence cleared on same-account and different-account replacement, BroadcastChannel=' + channel)
    }

    await page.clock.install()
    const advance = () => page.clock.fastForward(3545000)
    const beginRefresh = async () => {
      const delayed = holdRefresh = gate()
      await advance()
      await timeout(delayed.started)
      return delayed
    }
    await login()
    await rows.first().click()
    await panel.waitFor()
    const original = await storedIdentity(page)
    const observer = await secondTab()
    await observer.waitForSelector('.ri-row')
    const previousCount = sessions.size
    const refreshed = page.waitForResponse(r => r.url().includes('grant_type=refresh_token'))
    await advance()
    await (await refreshed).finished()
    await page.waitForFunction(() => {
      const key = Object.keys(localStorage).find(k => k.endsWith('-auth-token'))
      return JSON.parse(localStorage.getItem(key)).expires_at * 1000 > Date.now() + 3000000
    })
    await observer.locator('.ri-row').first().click()
    await observer.waitForSelector('.ri-detail')
    assert.deepEqual(await storedIdentity(observer), original)
    assert.equal(sessions.size, previousCount + 1)
    await observer.close()
    assert.deepEqual(await storedIdentity(page), original)
    assert.equal(await panel.isVisible(), true)
    await page.reload()
    await rows.first().waitFor()
    assert.deepEqual(await storedIdentity(page), original)
    await signOut(page)
    console.log('PASS two tabs share one real refresh rotation, keep the same evidence owner and survive reload')

    const replacementTab = await secondTab()
    await login()
    await rows.first().waitFor()
    const stale = await beginRefresh()
    await signIn(replacementTab, alternate)
    await replacementTab.getByText(alternate.email).waitFor()
    const newerIdentity = await storedIdentity(replacementTab)
    await finish(stale, 'refresh_token')
    await page.waitForSelector('#login-view')
    assert.deepEqual(await storedIdentity(page), newerIdentity)
    await replacementTab.reload()
    await replacementTab.getByText(alternate.email).waitFor()
    assert.equal(await replacementTab.locator('.ri-row').count(), 0)
    await signOut(replacementTab)
    await replacementTab.close()
    console.log('PASS delayed refresh cannot overwrite the next account or change reload identity')

    await login()
    await rows.first().waitFor()
    const interrupted = await beginRefresh()
    logoutStatus = 500
    await page.click('#logout-btn')
    await page.getByText(/could not be confirmed/).waitFor()
    await finish(interrupted, 'refresh_token')
    await page.reload()
    await cleared(page)
    logoutStatus = 204
    console.log('PASS failed logout during refresh cannot restore credentials after reload')

    await login()
    await rows.first().click()
    await panel.waitFor()
    rejectRefresh = true
    await advance()
    await page.getByText(/Session expired/).waitFor()
    await cleared(page)
    rejectRefresh = false
    console.log('PASS rejected refresh clears credentials and the open case')

    await login()
    await rows.first().click()
    await panel.waitFor()
    const expiredRefresh = await beginRefresh()
    await page.clock.fastForward(61000)
    await page.waitForSelector('#login-view')
    assert.equal(await page.textContent('#content'), '')
    await finish(expiredRefresh, 'refresh_token')
    await cleared(page)
    await page.reload()
    await cleared(page)
    await login()
    await rows.first().waitFor()
    rejectRequest = true
    await rows.first().click()
    await page.getByText(/Session expired/).waitFor()
    await cleared(page)
    await page.reload()
    await cleared(page)
    assert.deepEqual(errors, [])
    console.log('PASS expiry closes the visible case during a pending refresh and Edge 401 ends the new workspace')
    rejectRequest = false
    // Exercise the response guard independently of storage event delivery.
    const lagging = await context.newPage()
    lagging.setDefaultTimeout(5000)
    lagging.on('pageerror', e => errors.push(e.message))
    await lagging.addInitScript(() => {
      window.addEventListener('storage', event => event.stopImmediatePropagation(), true)
    })
    await lagging.goto(url)
    await signIn(lagging, user)
    await lagging.waitForSelector('.ri-row')
    const late = gate()
    holdDetail = { started: late.start, release: late.wait }
    await lagging.locator('.ri-row').first().click()
    await timeout(late.started)
    await signIn(page, alternate)
    await page.getByText(alternate.email).waitFor()
    assert.equal(await lagging.locator('#app').isVisible(), true)
    assert.equal(await lagging.locator('.ri-detail').isVisible(), false)
    late.release()
    await lagging.waitForSelector('#login-view')
    assert.equal(await lagging.textContent('#content'), '')
    assert.equal((await storedIdentity(lagging)).account, alternate)
    await lagging.close()
    await signOut(page)
    assert.deepEqual(errors, [])
    console.log('PASS confidential response rechecks storage even before any cross-tab notification')
  } finally { await browser.close() }
}
run().catch(e => { console.error(e); process.exitCode = 1 })
