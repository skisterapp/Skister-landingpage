// Offline dashboard regression. Intercept every request, including Auth and all CDN assets.
const { chromium, webkit } = require('playwright')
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
  const engine = process.env.SK156_BROWSER || 'chromium'
  assert.ok(['chromium', 'webkit'].includes(engine))
  const browser = engine === 'webkit' ? await webkit.launch() : await chromium.launch({ args: ['--disable-background-networking'] })
  console.log(engine, browser.version())
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const actions = []
    let deny = false
    let lastLogoutSid
    let logoutStatus = 204
    let meRequests = 0, logins = 0, logouts = 0, queues = 0, revision = 1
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
        lastLogoutSid = sessions.get(req.headers().authorization).sid
        logouts++
        const held = holdLogout
        holdLogout = null
        if (held) { held.start(); await held.wait }
        return logoutStatus === 204 ? route.fulfill({ status: 204, headers: cors }) : json({ message: 'Synthetic failure' }, logoutStatus)
      }
      if (path.endsWith('/landing-cms/me')) {
        meRequests++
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
    const clearedView = async target => {
      await target.waitForSelector('#login-view')
      for (const selector of ['#login-email', '#login-password']) assert.equal(await target.inputValue(selector), '')
      for (const selector of ['#content', '#user-bar', '#toast', '#page-title', '#topbar-actions', '#modal-title', '#modal-body', '#modal-footer']) {
        assert.equal(await target.textContent(selector), '', selector)
      }
    }
    const cleared = async target => {
      await clearedView(target)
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

    // Start with a genuine synthetic session so every unsupported tab must
    // decline both a fresh login and automatic restoration of that session.
    await login()
    await rows.first().waitFor()
    const saved = await storedIdentity(page)
    const callsBefore = { logins, queues, meRequests, rotations: sessions.size }
    const unavailable = async feature => {
      const tab = await context.newPage()
      tab.setDefaultTimeout(5000)
      tab.on('pageerror', e => errors.push(e.message))
      await tab.addInitScript(name => {
        const remove = (object, key) => Object.defineProperty(object, key, { value: undefined })
        if (name === 'noLocks') remove(navigator, 'locks')
        if (name === 'noRequest') remove(navigator.locks, 'request')
        if (name === 'denied') Object.defineProperty(navigator.locks, 'request', {
          value: () => Promise.reject(new DOMException('Denied', 'SecurityError')),
        })
        if (name === 'timeout') remove(AbortSignal, 'timeout')
        if (name === 'throwIfAborted') remove(AbortSignal.prototype, 'throwIfAborted')
        if (name === 'randomUUID') remove(crypto, 'randomUUID')
        for (const key of ['localStorage', 'sessionStorage']) {
          if (name === key || name === 'bothStores') Object.defineProperty(window, key, {
            get: () => { throw new DOMException('Denied', 'SecurityError') },
          })
        }
        if (name === 'controller') remove(window, 'AbortController')
        if (name === 'signal') remove(window, 'AbortSignal')
      }, feature)
      await tab.goto(feature === 'http' ? url.replace('https:', 'http:') : url)
      const message = tab.getByRole('alert')
      await message.waitFor()
      assert.match(await message.textContent(), /secure sign-in is unavailable.*HTTPS.*site data.*reload/i, feature)
      assert.equal(await tab.isDisabled('#login-btn'), true, feature)
      assert.equal(await tab.isVisible('#app'), false, feature)
      assert.equal(await tab.textContent('#content'), '', feature)
      assert.equal(await tab.textContent('#user-bar'), '', feature)
      await tab.close()
    }
    for (const name of ['http', 'noLocks', 'noRequest', 'denied', 'localStorage', 'sessionStorage']) await unavailable(name)
    assert.deepEqual({ logins, queues, meRequests, rotations: sessions.size }, callsBefore)
    console.log('PASS HTTP, missing or rejected locks and storage denial block login and restoration with guidance')
    for (const name of ['timeout', 'throwIfAborted', 'randomUUID', 'controller', 'signal']) await unavailable(name)
    assert.deepEqual({ logins, queues, meRequests, rotations: sessions.size }, callsBefore)
    assert.deepEqual(await storedIdentity(page), saved)
    assert.deepEqual(errors, [])
    console.log('PASS missing AbortSignal helpers, AbortController or secure UUID support prevent authentication')

    // Lock permission can change while a reviewer has confidential data open.
    const rejectLocks = target => target.evaluate(() => {
      window.deniedLocks = 0
      Object.defineProperty(navigator, 'locks', {
        value: { request: () => {
          window.deniedLocks++
          return Promise.reject(new DOMException('Denied', 'SecurityError'))
        } },
      })
    })
    for (const status of [500, 204]) {
      logoutStatus = status
      const priorLogouts = logouts
      const otherTab = await secondTab()
      await otherTab.waitForSelector('.ri-row')
      await rows.first().click()
      await panel.waitFor()
      await rejectLocks(page)
      await page.click('#logout-btn')
      const feedback = status === 204 ? /Server sign-out succeeded/ : /Server sign-out could not be confirmed/
      await page.getByText(feedback).waitFor()
      assert.equal(logouts, priorLogouts + 1)
      assert.ok(await page.evaluate(() => window.deniedLocks > 0))
      await cleared(page)
      await cleared(otherTab)
      await otherTab.close()
      const beforeReload = meRequests
      await page.reload()
      await page.waitForSelector('#login-btn:enabled')
      await cleared(page)
      if (status === 500) await page.getByText(feedback).waitFor()
      assert.equal(meRequests, beforeReload)
      await login()
      await rows.first().waitFor()
      console.log('PASS lock rejection during logout clears both tabs and survives reload, HTTP ' + status)
    }

    // A delayed denial must never remove or revoke an intervening login.
    await signOut(page)
    for (const account of [alternate, user]) {
      const replacement = await secondTab()
      await login()
      await rows.first().click()
      await panel.waitFor()
      const old = await storedIdentity(page)
      const before = logouts
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'locks', {
          value: { request: () => new Promise((_, reject) => {
            window.rejectPending = () => reject(new DOMException('Denied', 'SecurityError'))
          }) },
        })
      })
      await page.click('#logout-btn')
      assert.equal(await page.evaluate(() => typeof window.rejectPending), 'function')
      await signIn(replacement, account)
      await replacement.getByText(account.email).waitFor()
      const fresh = await storedIdentity(replacement)
      assert.notEqual(fresh.sid, old.sid)
      await page.evaluate(() => window.rejectPending())
      await page.waitForSelector('#login-btn:enabled')
      assert.equal(await page.textContent('#content'), '')
      assert.equal(logouts, before)
      assert.deepEqual(await storedIdentity(replacement), fresh)
      await replacement.reload()
      await replacement.getByText(account.email).waitFor()
      assert.deepEqual(await storedIdentity(replacement), fresh)
      await signOut(replacement)
      await replacement.close()
      await page.reload()
      await page.waitForSelector('#login-btn:enabled')
    }
    console.log('PASS delayed lock rejection preserves newer different-account and same-account sessions')

    // Do not infer server state from local storage operations or vice versa.
    for (const status of [500, 204]) {
      await login()
      await rows.first().click()
      await panel.waitFor()
      await rejectLocks(page)
      await page.evaluate(() => {
        for (const method of ['setItem', 'removeItem']) {
          const original = Storage.prototype[method]
          Storage.prototype[method] = function (...args) {
            if (this === localStorage) throw new DOMException('Denied', 'SecurityError')
            return original.apply(this, args)
          }
        }
      })
      logoutStatus = status
      const priorLogouts = logouts
      await page.click('#logout-btn')
      const outcome = status === 204 ? /Server sign-out succeeded/ : /Server sign-out could not be confirmed/
      await page.getByText(outcome).waitFor()
      assert.equal(logouts, priorLogouts + 1)
      assert.match(await page.textContent('#login-error'), /Local sign-out could not be confirmed.*Clear site data/)
      assert.equal(await page.textContent('#content'), '')
      assert.ok(await storedIdentity(page), 'denied removal must leave credentials for the reload check')
      const beforeRestore = meRequests
      await page.reload()
      await page.getByText(/Local sign-out could not be confirmed/i).waitFor()
      assert.equal(meRequests, beforeRestore)
      await login()
      await rows.first().waitFor()
      logoutStatus = 204
      await signOut(page)
      console.log('PASS denied local cleanup blocks tab restoration and reports independent HTTP ' + status + ' outcome')
    }

    await login()
    await rows.first().waitFor()
    await page.evaluate(() => {
      const set = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (key.endsWith('-cms-logout') && value.endsWith(':confirmed')) {
          window.receiptDenied = true
          throw new DOMException('Denied', 'SecurityError')
        }
        return set.call(this, key, value)
      }
    })
    await signOut(page)
    assert.equal(await page.evaluate(() => window.receiptDenied), true)
    await page.reload()
    await page.waitForSelector('#login-btn:enabled')
    await cleared(page)
    assert.doesNotMatch(await page.textContent('#login-error'), /could not be confirmed/)
    assert.deepEqual(errors, [])
    console.log('PASS blocked status writes cannot change a confirmed server outcome or reopen the session')

    // Permissions change after a real password grant and a case is open.
    // The unaffected tab can inspect the shared credential even when the
    // departing tab loses access to the storage object itself.
    for (const blocked of [[], ['sessionStorage'], ['localStorage'], ['sessionStorage', 'localStorage']]) {
      const persistentDenied = blocked.includes('localStorage')
      const tabDenied = blocked.includes('sessionStorage')
      for (const reject of [false, true]) {
        const outcomes = tabDenied && !persistentDenied ? [204, 500, 'replacement'] : [204, 'replacement']
        for (const outcome of outcomes) {
          const replacing = outcome === 'replacement'
          const observer = await secondTab()
          await observer.waitForSelector('#login-btn:enabled')
          await login()
          await rows.first().click()
          await panel.waitFor()
          const original = await storedIdentity(observer)
          if (!persistentDenied && !replacing) await observer.evaluate(() => {
            const key = Object.keys(localStorage).find(k => k.endsWith('-auth-token'))
            for (const suffix of ['-user', '-code-verifier']) localStorage.setItem(key + suffix, 'fixture')
          })
          const before = logouts
          logoutStatus = replacing ? 204 : outcome
          await page.evaluate(({ blocked, reject, replacing }) => {
            for (const key of blocked) Object.defineProperty(window, key, {
              get() { throw new DOMException('Denied', 'SecurityError') },
            })
            // Pause before acquiring the real write lock so a second login
            // can win before either the callback or the rejection fallback.
            const request = navigator.locks.request.bind(navigator.locks)
            Object.defineProperty(navigator, 'locks', { value: { request(name, action) {
              const run = () => {
                if (reject) {
                  window.logoutLock = 'rejected'
                  return Promise.reject(new DOMException('Denied', 'SecurityError'))
                }
                return request(name, lock => {
                  window.logoutLock = 'acquired'
                  return action(lock)
                })
              }
              if (!replacing) return run()
              return new Promise(resolve => { window.resumeLogout = () => resolve(run()) })
            } } })
          }, { blocked, reject, replacing })
          await page.click('#logout-btn')
          let expected = persistentDenied ? original : undefined
          if (replacing) {
            await clearedView(page)
            assert.equal(await page.evaluate(() => typeof window.resumeLogout), 'function')
            const account = reject ? user : alternate
            await signIn(observer, account)
            await observer.getByText(account.email).waitFor()
            expected = await storedIdentity(observer)
            assert.notEqual(expected.sid, original.sid)
            await page.evaluate(() => window.resumeLogout())
          }
          await page.waitForSelector('#login-btn:enabled')
          await clearedView(page)
          const message = await page.textContent('#login-error')
          assert.equal(await page.evaluate(() => window.logoutLock), reject ? 'rejected' : 'acquired')
          const requested = !persistentDenied && !replacing
          assert.equal(logouts, before + Number(requested))
          assert.deepEqual(await storedIdentity(observer), expected)
          if (requested) {
            assert.equal(lastLogoutSid, original.sid)
            assert.match(message, /Signed out locally\./)
            assert.match(message, outcome === 204 ? /Server sign-out succeeded/ : /Server sign-out could not be confirmed/)
            assert.deepEqual(await observer.evaluate(() => Object.keys(localStorage)
              .filter(k => /-auth-token(?:-user|-code-verifier)?$/.test(k))), [])
          } else {
            assert.match(message, /Server sign-out was not requested/)
            assert.doesNotMatch(message, /Signed out locally|Server sign-out succeeded/)
            if (persistentDenied) {
              assert.match(message, /Local sign-out could not be confirmed.*Clear site data/)
              if (tabDenied) assert.match(message, /may return on reload/)
              else assert.equal(await page.evaluate(() => {
                const key = Object.keys(sessionStorage).find(k => k.endsWith('-cms-logout'))
                return sessionStorage.getItem(key)
              }), original.sid)
            } else assert.match(message, /session changed/)
          }
          // Reload with permissions restored if at least one barrier was
          // possible. With neither store, verify the warning and retained
          // credential, then use the unrestricted tab for explicit cleanup.
          const beforeReload = meRequests
          if (!replacing && persistentDenied && tabDenied) {
            await unavailable('bothStores')
          } else if (!replacing) {
            await page.reload()
            await page.waitForSelector('#login-btn:enabled')
            await clearedView(page)
            if (persistentDenied) await page.getByText(/Local sign-out could not be confirmed/).waitFor()
            if (outcome === 500) await page.getByText(/Server sign-out could not be confirmed/).waitFor()
          }
          assert.equal(meRequests, beforeReload)
          logoutStatus = 204
          if (expected) {
            await observer.reload()
            await observer.getByText(expected.account.email).waitFor()
            assert.deepEqual(await storedIdentity(observer), expected)
            await signOut(observer)
            await page.reload()
            await page.waitForSelector('#login-btn:enabled')
          }
          await observer.close()
          await cleared(page)
          assert.deepEqual(errors, [])
          const storage = blocked.length ? blocked.join('+') + ' denied' : 'both stores available'
          const result = replacing ? (reject ? 'same' : 'different') + '-account replacement'
            : requested ? 'HTTP ' + outcome : 'no verified token'
          console.log('PASS logout with ' + storage + ', locks ' + (reject ? 'rejected' : 'working') + ', ' + result)
        }
      }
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
