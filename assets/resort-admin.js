(function () {
  const SUPABASE_URL = 'https://ayomhapkzckbhgwxenwr.supabase.co'
  const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImF5b21oYXBremNrYmhnd3hlbndyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE2MDU5NzEsImV4cCI6MjA4NzE4MTk3MX0.z5ZOt2q6wG75jgr2qM9cSguDAwrq9scwt6YzRlXuKO8'
  const $ = sel => document.querySelector(sel)
  const guidance = 'Secure sign-in is unavailable. Use an up-to-date browser over HTTPS, allow site data and reload this page.'
  const remoteWarning = 'Server sign-out could not be confirmed. Other sessions may still be active.'
  const localWarning = 'Local sign-out could not be confirmed. Clear site data before sharing this browser.'
  // Check before constructing the controller or restoring any saved session.
  // BroadcastChannel is optional. Storage events still invalidate the view.
  function supported() {
    try {
      return window.isSecureContext && typeof window.supabase?.createClient === 'function' &&
        typeof navigator.locks?.request === 'function' && typeof window.crypto?.randomUUID === 'function' &&
        typeof window.AbortController === 'function' && typeof window.AbortSignal?.timeout === 'function' &&
        typeof window.AbortSignal?.prototype?.throwIfAborted === 'function' &&
        [window.fetch, window.atob, window.URL, window.URLSearchParams, window.DOMException,
          window.Headers, window.Request, window.Response, Element.prototype.replaceChildren,
          Array.prototype.at].every(api => typeof api === 'function')
    } catch { return false }
  }
  if (!supported()) {
    loginMessage(guidance)
    return
  }
  let authReady = false

  const EDGE = SUPABASE_URL + '/functions/v1/make-server-080ebf84'

  // Share the normal CMS session, never the SDK's in-flight writes. A local
  // generation is an AbortSignal. Across tabs a password login has a unique
  // ticket and a signed-in session has the stable (sub, session_id) pair.
  const authKey = 'sb-' + new URL(SUPABASE_URL).hostname.split('.')[0] + '-auth-token'
  const logoutKey = authKey + '-cms-logout'
  const loginKey = authKey + '-cms-login'
  const credentialKeys = [authKey, authKey + '-user', authKey + '-code-verifier']
  const logoutWarning = 'Signed out locally. ' + remoteWarning
  const expired = 'Session expired. Sign in again.'
  const changed = () => new DOMException('Session changed', 'AbortError')
  const commit = fn => navigator.locks.request(authKey + '-cms-write', fn)
  let requests = new AbortController()
  let active = null
  let pending = null
  let renewal, expiry

  // Decode only for cache coherence. Edge validates the JWT and CMS role.
  function identify(session) {
    try {
      const encoded = session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
      const { sub, session_id: sid, exp } = JSON.parse(atob(encoded))
      if (!sub || sub !== session.user.id || typeof sid !== 'string' || !sid ||
          !Number.isSafeInteger(exp) || !session.refresh_token) return null
      return { id: JSON.stringify([sub, sid]), sid, expires: exp * 1000, session }
    } catch { return null }
  }

  function savedSession() {
    const raw = localStorage.getItem(authKey)
    try { return identify(JSON.parse(raw)) } catch { return null }
  }

  // Existing unscoped logout markers still apply. New markers belong only to
  // the departing session, including for a new login by the same reviewer.
  function logoutMarker(value) {
    const marker = localStorage.getItem(logoutKey)
    if (value && marker?.startsWith('end:') && !marker.startsWith('end:' + value.sid + ':')) return null
    return marker
  }

  function stored() {
    try {
      const value = savedSession()
      if (!value || logoutMarker(value) || sessionStorage.getItem(logoutKey) === value.sid) return null
      return value
    } catch { return null }
  }

  function forgetSession() {
    for (const key of credentialKeys) localStorage.removeItem(key)
  }

  // Auth runs in memory per operation. No delayed SDK save, remove, retry or
  // broadcast can publish a result to the next administrator's storage.
  async function withAuth(operation) {
    const { auth } = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false,
        storageKey: authKey + '-' + crypto.randomUUID() },
      global: { fetch: (url, opts) => fetch(url, { ...opts, signal: AbortSignal.timeout(12000) }) },
    })
    try { return await operation(auth) } finally { await auth.dispose?.() }
  }

  function expire(value) {
    // Drop only the rejected credentials. A newer rotation or login wins.
    clearDashboard()
    loginMessage(expired)
    return commit(() => {
      if (stored()?.session.access_token === value.session.access_token) forgetSession()
    })
  }

  function current(owner, allowExpired = false) {
    if (!owner || active !== owner || owner.signal.aborted) throw changed()
    const value = stored()
    if (value?.id !== owner.id) {
      clearDashboard()
      loginMessage('Session changed. Sign in again.')
      throw changed()
    }
    if (!allowExpired && value.expires <= Date.now()) {
      expire(value).catch(() => {})
      throw changed()
    }
    return value
  }

  function renew(owner) {
    refresh(owner).catch(() => {
      if (active === owner) {
        clearDashboard()
        loginMessage('Could not renew this session. Sign in again.')
      }
    })
  }

  function schedule(owner) {
    const value = current(owner)
    clearTimeout(renewal)
    clearTimeout(expiry)
    const remaining = value.expires - Date.now()
    if (owner.retryAt && remaining > 60000) owner.retryAt = 0
    renewal = setTimeout(() => renew(owner), Math.max(1000, remaining - 60000, (owner.retryAt || 0) - Date.now()))
    expiry = setTimeout(reconcile, remaining + 1)
  }

  // Serialize rotations per session, independently of password login/logout.
  // Never hold the shared write lock while waiting for Auth.
  async function refresh(owner) {
    return navigator.locks.request(authKey + '-refresh-' + owner.id, async () => {
      const previous = current(owner, !cmsRole)
      if (previous.expires > Date.now() + 60000) return schedule(owner)
      let next
      try {
        const { data, error } = await withAuth(auth => auth.refreshSession({
          refresh_token: previous.session.refresh_token,
        }))
        if (error) throw error
        next = identify(data.session)
      } catch (error) {
        if (!error.status || error.status >= 500 || error.status === 429) {
          owner.retryAt = Date.now() + 10000
          schedule(owner)
          return
        }
      }
      await commit(() => {
        const latest = current(owner, !cmsRole)
        if (latest.session.refresh_token !== previous.session.refresh_token) return schedule(owner)
        if (next?.id !== owner.id || next.expires <= Date.now()) {
          forgetSession()
          clearDashboard()
          loginMessage(expired)
          throw changed()
        }
        localStorage.setItem(authKey, JSON.stringify(next.session))
        schedule(owner)
      })
    })
  }

  let cmsRole = null
  let currentPage = 'dashboard'
  let chartInstances = []

  const content = $('#content')
  const pageTitle = $('#page-title')
  const topbarActions = $('#topbar-actions')

  function toast(msg, isErr) {
    const el = $('#toast')
    el.textContent = msg
    el.className = 'toast' + (isErr ? ' error' : '')
    el.classList.remove('hidden')
    setTimeout(() => el.classList.add('hidden'), isErr ? 8000 : 4000)
  }

  function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }

  async function api(path, opts) {
    const owner = active
    const { session } = current(owner)
    const headers = Object.assign({ Authorization: 'Bearer ' + session.access_token, apikey: SUPABASE_ANON_KEY }, opts?.headers || {})
    const res = await fetch(EDGE + path, Object.assign({}, opts, { headers, signal: owner.signal, cache: 'no-store' }))
    const text = await res.text()
    const latest = current(owner)
    if (res.status === 401 && latest.session.access_token === session.access_token) {
      await expire(latest)
      throw changed()
    }
    let json = {}
    try { json = text ? JSON.parse(text) : {} } catch { throw new Error('Invalid server response') }
    if (!res.ok) throw Object.assign(new Error(json.error || res.statusText || 'Request failed'), { status: res.status })
    return json
  }

  function showLogin() {
    $('#login-view').classList.remove('hidden')
    $('#app').classList.add('hidden')
  }

  function showApp() {
    $('#login-view').classList.add('hidden')
    $('#app').classList.remove('hidden')
  }

  function destroyCharts() {
    chartInstances.forEach((c) => c.destroy())
    chartInstances = []
  }

  function switchPage(page) {
    if (!active || cmsRole !== 'admin') return
    try { current(active) } catch { return }
    if (currentPage === 'reports') content.replaceChildren()
    currentPage = page
    document.querySelectorAll('.nav-link[data-page]').forEach((el) => {
      el.classList.toggle('active', el.getAttribute('data-page') === page)
    })
    const titles = {
      dashboard: 'Dashboard',
      resorts: 'Ski Resorts',
      pending: 'Pending Requests',
      countries: 'Countries',
      regions: 'Regions',
      areas: 'Areas',
      import: 'Import / Sync',
      analytics: 'Home Ski Network Analytics',
      communities: 'Communities',
      clubs: 'Ski Clubs',
      events: 'Ski Network Events',
      moderation: 'Moderation',
      reports: 'Report inbox',
      settings: 'Settings',
      editor: 'Ski Resort Editor',
    }
    pageTitle.textContent = titles[page] || page
    topbarActions.innerHTML = ''
    destroyCharts()
    if (page === 'dashboard') renderDashboard()
    else if (page === 'resorts') renderResortsList()
    else if (page === 'pending') renderPending()
    else if (page === 'countries') renderHierarchy('countries')
    else if (page === 'regions') renderHierarchy('regions')
    else if (page === 'areas') renderHierarchy('areas')
    else if (page === 'import') renderImport()
    else if (page === 'analytics') renderAnalytics()
    else if (page === 'communities') renderCommunities()
    else if (page === 'clubs') renderClubs()
    else if (page === 'events') renderEvents()
    else if (page === 'moderation') renderModeration()
    else if (page === 'reports') mountReportInbox(content, api, esc)
    else if (page === 'settings') renderSettings()
  }

  function loginMessage(message, info = false) {
    const box = $('#login-error')
    box.setAttribute('role', info ? 'status' : 'alert')
    box.className = info ? 'sub' : 'login-error' + (message ? ' show' : '')
    box.textContent = message
  }

  function clearDashboard() {
    requests.abort()
    requests = new AbortController()
    cmsRole = null
    active = pending = null
    clearTimeout(renewal)
    clearTimeout(expiry)
    $('#login-email').value = ''
    $('#login-password').value = ''
    $('#login-btn').disabled = !authReady
    destroyCharts()
    resortsState = { q: '', sort: 'name', page: 1 }
    for (const el of [content, topbarActions, pageTitle, $('#user-bar'), $('#toast'),
      $('#modal-title'), $('#modal-body'), $('#modal-footer')]) el.replaceChildren()
    $('#modal').classList.add('hidden')
    $('#toast').classList.add('hidden')
    showLogin()
  }

  // Only logout may fall back on lock denial. Never retry a callback that
  // already ran, or bypass the lock for login, refresh or an evidence write.
  async function logoutWrite(action) {
    let entered = false
    try {
      return await commit(() => {
        entered = true
        return action()
      })
    } catch (error) {
      if (entered) throw error
      return action()
    }
  }

  async function logout(reason = '') {
    if (!active) return
    const owner = active
    clearDashboard()
    const { signal } = requests
    $('#login-btn').disabled = true
    const marker = 'end:' + owner.sid + ':' + crypto.randomUUID()
    const blockTab = () => {
      try {
        sessionStorage.setItem(logoutKey, owner.sid)
        return sessionStorage.getItem(logoutKey) === owner.sid
      } catch { return false }
    }
    let token
    const endLocalSession = () => {
      // Only cleanup may read the shared credential without the tab's
      // restoration check. Verify the departing identity inside the write
      // lock (or its synchronous fallback), including after a delayed denial.
      try {
        if (savedSession()?.id !== owner.id) return 'replaced'
        try { localStorage.setItem(logoutKey, marker) } catch { /* still try removal */ }
        const prior = savedSession()
        if (prior?.id !== owner.id) return 'replaced'
        token = prior.session.access_token
        forgetSession()
        const remaining = savedSession()
        if (remaining && remaining.id !== owner.id) return 'replaced'
        if (credentialKeys.every(key => localStorage.getItem(key) === null)) return 'cleared'
      } catch { /* try the independent tab barrier */ }
      return blockTab() ? 'blocked' : 'unconfirmed'
    }
    window.addEventListener('pagehide', endLocalSession, { once: true })
    try {
      const local = await logoutWrite(endLocalSession)
      if (signal.aborted) return
      if (local === 'replaced') {
        loginMessage('The session changed. Server sign-out was not requested.')
        return
      }
      const cleared = local === 'cleared'
      const warning = localWarning + (local === 'unconfirmed' ? ' This session may return on reload.' : '')
      const prefix = (reason ? reason + ' ' : '') + (cleared ? 'Signed out locally.' : warning)
      if (!token) {
        loginMessage(prefix + ' Server sign-out was not requested because the session could not be verified.')
        return
      }
      loginMessage(prefix + ' Requesting server sign-out…', cleared && !reason)
      // Use the departing user's JWT. The high-level signOut helper treats
      // some 401/403/404 responses as successful local removal.
      let confirmed = false
      try {
        const { error } = await withAuth(auth => auth.admin.signOut(token, 'global'))
        confirmed = !error
      } catch { /* report unconfirmed revocation */ }
      if (signal.aborted) return
      // Failure to store the receipt cannot undo a verified HTTP outcome.
      if (confirmed && cleared) {
        try {
          await logoutWrite(() => {
            if (!signal.aborted && localStorage.getItem(logoutKey) === marker && !savedSession()) {
              localStorage.setItem(logoutKey, marker + ':confirmed')
            }
          })
        } catch {
          // A receipt applies only to this logout. Leave the barrier intact.
          try { sessionStorage.setItem(logoutKey + '-receipt', marker) } catch { /* no durable receipt */ }
        }
      }
      if (!signal.aborted) {
        loginMessage(prefix + ' ' + (confirmed ? 'Server sign-out succeeded.' : remoteWarning),
          cleared && confirmed && !reason)
      }
    } catch {
      if (!signal.aborted) {
        blockTab()
        loginMessage(localWarning + ' ' + remoteWarning)
      }
    } finally {
      window.removeEventListener('pagehide', endLocalSession)
      if (!signal.aborted) $('#login-btn').disabled = !authReady
    }
  }

  async function activate(value, signal) {
    signal.throwIfAborted()
    const owner = { id: value.id, sid: value.sid, signal }
    active = owner
    if (value.expires <= Date.now() + 60000) await refresh(owner)
    schedule(owner)
    const me = await api('/landing-cms/me')
    const { session } = current(owner)
    if (me.userId !== session.user.id || me.role !== 'admin') {
      await logout('Admin access required.')
      return
    }
    cmsRole = me.role
    $('#user-bar').textContent = me.email || me.userId
    showApp()
    switchPage(location.hash === '#reports' ? 'reports' : 'dashboard')
  }

  function ownsLogin(ticket) {
    return pending === ticket && localStorage.getItem(loginKey) === ticket.key &&
      localStorage.getItem(logoutKey) === ticket.marker && stored()?.id === ticket.before
  }

  $('#login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault()
    const btn = $('#login-btn')
    if (btn.disabled || !authReady) return
    const email = $('#login-email').value.trim()
    const password = $('#login-password').value
    clearDashboard()
    const { signal } = requests
    loginMessage('')
    btn.disabled = true
    try {
      const ticket = { key: crypto.randomUUID(), marker: localStorage.getItem(logoutKey), before: stored()?.id }
      await commit(() => {
        signal.throwIfAborted()
        if (ticket.marker !== localStorage.getItem(logoutKey) || ticket.before !== stored()?.id) throw changed()
        pending = ticket
        localStorage.setItem(loginKey, ticket.key)
      })
      const { data, error } = await withAuth(auth => auth.signInWithPassword({ email, password }))
      signal.throwIfAborted()
      if (error) throw error
      const value = identify(data.session)
      if (!value || value.expires <= Date.now()) throw new Error('Invalid session. Sign in again.')
      await commit(() => {
        if (!ownsLogin(ticket)) throw changed()
        localStorage.setItem(authKey, JSON.stringify(value.session))
        localStorage.removeItem(logoutKey)
        pending = null
      })
      await activate(value, signal)
    } catch (ex) {
      if (!signal.aborted) {
        clearDashboard()
        if (ex.name === 'AuthApiError') loginMessage(ex.message)
        else if (ex.name === 'AbortError') loginMessage('Session changed. Sign in again.')
        else if (ex.name === 'SecurityError' || !supported()) {
          authReady = false
          loginMessage(guidance)
        } else loginMessage('Could not sign in. Check your connection and try again.')
      }
    } finally {
      if (!signal.aborted) btn.disabled = !authReady
    }
  })

  // Always re-read storage, including nonempty replacements. Delayed events
  // are hints, never authorization. This path does not need BroadcastChannel.
  function reconcile() {
    try {
      if (pending && !ownsLogin(pending)) clearDashboard()
      if (active) schedule(active)
    } catch { clearDashboard() }
  }
  window.addEventListener('storage', event => {
    if (!authReady) return
    if (!active && !pending && (event.key === null || (event.key === logoutKey && event.newValue))) {
      clearDashboard()
    }
    if ([authKey, logoutKey, loginKey, null].includes(event.key)) reconcile()
  })
  window.addEventListener('focus', reconcile)
  document.addEventListener('visibilitychange', reconcile)
  window.addEventListener('pagehide', clearDashboard)
  window.addEventListener('pageshow', event => {
    if (event.persisted) init()
  })
  $('#logout-btn')?.addEventListener('click', () => logout())

  document.querySelectorAll('.nav-link[data-page]').forEach((btn) => {
    btn.addEventListener('click', () => switchPage(btn.getAttribute('data-page')))
  })

  document.querySelectorAll('[data-close-modal]').forEach((el) => {
    el.addEventListener('click', () => $('#modal').classList.add('hidden'))
  })

  function openModal(title, bodyHtml, footerHtml) {
    $('#modal-title').textContent = title
    $('#modal-body').innerHTML = bodyHtml
    $('#modal-footer').innerHTML = footerHtml || ''
    $('#modal').classList.remove('hidden')
  }

  async function renderDashboard() {
    content.innerHTML = '<div class="loading"><i class="fa-solid fa-spinner fa-spin"></i> Loading dashboard…</div>'
    try {
      const data = await api('/ski-resorts/admin/dashboard')
      const s = data.stats
      content.innerHTML = `
        <div class="stats">
          <div class="stat"><div class="num">${s.totalResorts}</div><div class="lbl">Ski Resorts</div></div>
          <div class="stat"><div class="num">${s.pendingRequests}</div><div class="lbl">Pending Requests</div></div>
          <div class="stat"><div class="num">${s.countries}</div><div class="lbl">Countries</div></div>
          <div class="stat"><div class="num">${s.regions}</div><div class="lbl">Regions</div></div>
          <div class="stat"><div class="num">${s.areas}</div><div class="lbl">Areas</div></div>
          <div class="stat"><div class="num">${s.resortsThisMonth}</div><div class="lbl">Added This Month</div></div>
        </div>
        <div class="charts">
          <div class="chart-card"><h3>New ski resorts over time</h3><canvas id="chart-growth"></canvas></div>
          <div class="chart-card"><h3>Pending requests</h3><canvas id="chart-pending"></canvas></div>
          <div class="chart-card"><h3>Top home Ski Networks</h3><canvas id="chart-home"></canvas></div>
          <div class="chart-card"><h3>Most searched</h3><canvas id="chart-search"></canvas></div>
        </div>`
      const charts = data.charts
      if (window.Chart) {
        chartInstances.push(new Chart($('#chart-growth'), {
          type: 'line',
          data: {
            labels: (charts.resortsOverTime || []).map((x) => x.month),
            datasets: [{ label: 'Resorts', data: (charts.resortsOverTime || []).map((x) => x.count), borderColor: '#00AF64', tension: 0.3 }],
          },
          options: { plugins: { legend: { display: false } }, scales: { x: { ticks: { color: '#b0b0b0' } }, y: { ticks: { color: '#b0b0b0' } } } },
        }))
        chartInstances.push(new Chart($('#chart-pending'), {
          type: 'bar',
          data: {
            labels: (charts.pendingRequests || []).map((x) => x.week),
            datasets: [{ label: 'Pending', data: (charts.pendingRequests || []).map((x) => x.count), backgroundColor: '#f59e0b' }],
          },
          options: { plugins: { legend: { display: false } }, scales: { x: { ticks: { color: '#b0b0b0' } }, y: { ticks: { color: '#b0b0b0' } } } },
        }))
        const homeTop = (charts.topHomeResorts || []).slice(0, 10)
        chartInstances.push(new Chart($('#chart-home'), {
          type: 'bar',
          data: {
            labels: homeTop.map((x) => x.official_name),
            datasets: [{ data: homeTop.map((x) => x.home_selection_count), backgroundColor: '#00AF64' }],
          },
          options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { ticks: { color: '#b0b0b0' } }, y: { ticks: { color: '#b0b0b0', font: { size: 10 } } } } },
        }))
        const searchTop = (charts.topSearchedResorts || []).slice(0, 10)
        chartInstances.push(new Chart($('#chart-search'), {
          type: 'bar',
          data: {
            labels: searchTop.map((x) => x.official_name),
            datasets: [{ data: searchTop.map((x) => x.search_hit_count), backgroundColor: '#61C58E' }],
          },
          options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { ticks: { color: '#b0b0b0' } }, y: { ticks: { color: '#b0b0b0', font: { size: 10 } } } } },
        }))
      }
    } catch (err) {
      if (err.name === 'AbortError') return
      content.innerHTML = '<div class="card"><div class="card-body">' + esc(err.message) + '</div></div>'
    }
  }

  let resortsState = { q: '', sort: 'name', page: 1 }

  async function renderResortsList() {
    topbarActions.innerHTML = '<button type="button" class="btn btn-primary btn-small" id="btn-new-resort"><i class="fa-solid fa-plus"></i> Add ski resort</button>'
    $('#btn-new-resort')?.addEventListener('click', () => openResortEditor(null))

    content.innerHTML = `
      <div class="card">
        <div class="card-header">
          <span>Ski resorts</span>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
            <input type="search" class="search-input" id="resort-search" placeholder="Search name, slug…" value="${esc(resortsState.q)}">
            <select id="resort-sort" class="search-input">
              <option value="name">Alphabetical</option>
              <option value="popular">Popularity</option>
              <option value="newest">Newest</option>
              <option value="edited">Recently edited</option>
            </select>
          </div>
        </div>
        <div class="card-body" id="resorts-table-wrap"><div class="skeleton"></div></div>
      </div>`
    $('#resort-sort').value = resortsState.sort
    $('#resort-search').addEventListener('input', (e) => {
      resortsState.q = e.target.value
      resortsState.page = 1
      loadResortsTable()
    })
    $('#resort-sort').addEventListener('change', (e) => {
      resortsState.sort = e.target.value
      resortsState.page = 1
      loadResortsTable()
    })
    loadResortsTable()
  }

  async function loadResortsTable() {
    const wrap = $('#resorts-table-wrap')
    try {
      const sp = new URLSearchParams({ q: resortsState.q, sort: resortsState.sort, page: String(resortsState.page), pageSize: '25' })
      const data = await api('/ski-resorts/admin/resorts?' + sp.toString())
      const rows = data.resorts || []
      if (!rows.length) {
        wrap.innerHTML = '<p style="color:var(--text-muted)">No resorts found.</p>'
        return
      }
      wrap.innerHTML = `<div class="table-wrap"><table>
        <thead><tr><th>Name</th><th>Location</th><th>Status</th><th>Home</th><th>Searches</th><th></th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td><strong>${esc(r.officialName)}</strong><br><span style="color:var(--text-muted);font-size:0.8rem">${esc(r.slug || '')}</span></td>
          <td>${esc([r.areaName, r.regionName, r.countryName].filter(Boolean).join(' · '))}</td>
          <td><span class="badge badge-${r.visibilityStatus === 'active' ? 'approved' : 'pending'}">${esc(r.visibilityStatus)}</span></td>
          <td>${r.homeSelectionCount ?? 0}</td>
          <td>${r.searchHitCount ?? 0}</td>
          <td><button type="button" class="btn btn-secondary btn-small" data-edit-resort="${r.id}">Edit</button></td>
        </tr>`).join('')}</tbody></table></div>
        <div class="pagination">
          <button type="button" class="btn btn-secondary btn-small" id="prev-page" ${resortsState.page <= 1 ? 'disabled' : ''}>Prev</button>
          <span>Page ${data.pagination.page} · ${data.pagination.total} total</span>
          <button type="button" class="btn btn-secondary btn-small" id="next-page" ${resortsState.page * data.pagination.pageSize >= data.pagination.total ? 'disabled' : ''}>Next</button>
        </div>`
      wrap.querySelectorAll('[data-edit-resort]').forEach((btn) => {
        btn.addEventListener('click', () => openResortEditor(btn.getAttribute('data-edit-resort')))
      })
      $('#prev-page')?.addEventListener('click', () => { resortsState.page--; loadResortsTable() })
      $('#next-page')?.addEventListener('click', () => { resortsState.page++; loadResortsTable() })
    } catch (err) {
      if (err.name === 'AbortError') return
      wrap.innerHTML = '<p class="badge badge-rejected">' + esc(err.message) + '</p>'
    }
  }

  async function openResortEditor(id) {
    pageTitle.textContent = id ? 'Edit Resort' : 'New Resort'
    topbarActions.innerHTML = '<button type="button" class="btn btn-secondary btn-small" id="back-to-list"><i class="fa-solid fa-arrow-left"></i> Back</button>'
    $('#back-to-list').addEventListener('click', () => switchPage('resorts'))

    content.innerHTML = '<div class="loading">Loading editor…</div>'
    let resort = { active: true, visibilityStatus: 'active', aliases: [], galleryUrls: [] }
    let history = []
    if (id) {
      const data = await api('/ski-resorts/admin/resorts/' + encodeURIComponent(id))
      resort = data.resort
      history = data.history || []
    }

    const [countries, regions, areas] = await Promise.all([
      api('/ski-resorts/admin/countries'),
      api('/ski-resorts/admin/regions'),
      api('/ski-resorts/admin/areas'),
    ])

    content.innerHTML = `
      <form id="resort-form" class="card"><div class="card-header">${id ? 'Edit' : 'Create'} resort</div><div class="card-body">
        <div class="form-grid">
          <div class="form-group"><label>Name *</label><input name="officialName" value="${esc(resort.officialName || '')}" required></div>
          <div class="form-group"><label>Slug</label><input name="slug" value="${esc(resort.slug || '')}"></div>
          <div class="form-group"><label>Alternate names (comma-separated)</label><input name="aliases" value="${esc((resort.aliases || []).join(', '))}"></div>
          <div class="form-group full"><label>Description</label><textarea name="description">${esc(resort.description || '')}</textarea></div>
          <div class="form-group"><label>Country *</label><select name="countryId" required>${(countries.countries || []).map((c) => `<option value="${c.id}" ${c.id === resort.countryId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
          <div class="form-group"><label>Region *</label><select name="regionId" required>${(regions.regions || []).map((r) => `<option value="${r.id}" ${r.id === resort.regionId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></div>
          <div class="form-group"><label>Area *</label><select name="areaId" required>${(areas.areas || []).map((a) => `<option value="${a.id}" ${a.id === resort.areaId ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
          <div class="form-group"><label>Latitude</label><input name="latitude" type="number" step="any" value="${resort.latitude ?? ''}"></div>
          <div class="form-group"><label>Longitude</label><input name="longitude" type="number" step="any" value="${resort.longitude ?? ''}"></div>
          <div class="form-group"><label>Elevation base (m)</label><input name="elevationBase" type="number" value="${resort.elevationBase ?? ''}"></div>
          <div class="form-group"><label>Elevation peak (m)</label><input name="elevationTop" type="number" value="${resort.elevationTop ?? ''}"></div>
          <div class="form-group"><label>Lift count</label><input name="liftCount" type="number" value="${resort.liftCount ?? ''}"></div>
          <div class="form-group"><label>Ski runs</label><input name="skiRuns" type="number" value="${resort.skiRuns ?? ''}"></div>
          <div class="form-group"><label>Longest run (km)</label><input name="longestRunKm" type="number" step="0.1" value="${resort.longestRunKm ?? ''}"></div>
          <div class="form-group"><label>Snow parks</label><input name="snowParks" type="number" value="${resort.snowParks ?? ''}"></div>
          <div class="form-group"><label>Website</label><input name="website" value="${esc(resort.website || '')}"></div>
          <div class="form-group"><label>Snow report URL</label><input name="snowReportUrl" value="${esc(resort.snowReportUrl || '')}"></div>
          <div class="form-group"><label>Webcam URL</label><input name="webcamUrl" value="${esc(resort.webcamUrl || '')}"></div>
          <div class="form-group"><label><input type="checkbox" name="hasParking" ${resort.hasParking ? 'checked' : ''}> Parking</label></div>
          <div class="form-group"><label><input type="checkbox" name="hasRentals" ${resort.hasRentals ? 'checked' : ''}> Rentals</label></div>
          <div class="form-group"><label><input type="checkbox" name="hasSkiSchool" ${resort.hasSkiSchool ? 'checked' : ''}> Ski school</label></div>
          <div class="form-group"><label><input type="checkbox" name="hasSnowmaking" ${resort.hasSnowmaking ? 'checked' : ''}> Snowmaking</label></div>
          <div class="form-group"><label><input type="checkbox" name="hasRestaurants" ${resort.hasRestaurants ? 'checked' : ''}> Restaurants</label></div>
          <div class="form-group"><label><input type="checkbox" name="hasHotels" ${resort.hasHotels ? 'checked' : ''}> Hotels</label></div>
          <div class="form-group"><label>Opening date</label><input name="openingDate" type="date" value="${esc(resort.openingDate || '')}"></div>
          <div class="form-group"><label>Closing date</label><input name="closingDate" type="date" value="${esc(resort.closingDate || '')}"></div>
          <div class="form-group full"><label>Parking info</label><textarea name="parkingInfo">${esc(resort.parkingInfo || '')}</textarea></div>
          <div class="form-group full"><label>Ski school info</label><textarea name="skiSchoolInfo">${esc(resort.skiSchoolInfo || '')}</textarea></div>
          <div class="form-group full"><label>Rental info</label><textarea name="rentalInfo">${esc(resort.rentalInfo || '')}</textarea></div>
          <div class="form-group"><label>Visibility</label><select name="visibilityStatus">
            ${['active', 'hidden', 'closed', 'seasonal'].map((v) => `<option value="${v}" ${resort.visibilityStatus === v ? 'selected' : ''}>${v}</option>`).join('')}
          </select></div>
          <div class="form-group"><label>Meta title</label><input name="metaTitle" value="${esc(resort.metaTitle || '')}"></div>
          <div class="form-group full"><label>Meta description</label><textarea name="metaDescription">${esc(resort.metaDescription || '')}</textarea></div>
        </div>
        <div id="duplicates-panel" class="card" style="margin-top:1rem;display:none"><div class="card-header">Possible duplicates</div><div class="card-body" id="duplicates-list"></div></div>
        ${id ? `<div class="card" style="margin-top:1rem"><div class="card-header">Images</div><div class="card-body form-grid">
          <div class="form-group"><label>Logo</label><input type="file" accept="image/*" data-upload="logo"></div>
          <div class="form-group"><label>Hero image</label><input type="file" accept="image/*" data-upload="hero"></div>
          <div class="form-group"><label>Gallery</label><input type="file" accept="image/*" multiple data-upload="gallery"></div>
        </div></div>` : ''}
        <div style="margin-top:1rem;display:flex;gap:0.5rem;flex-wrap:wrap">
          <button type="submit" class="btn btn-primary">Save & publish</button>
          ${id ? '<button type="button" class="btn btn-danger" id="btn-merge-resort">Merge into…</button>' : ''}
        </div>
      </div></form>
      ${history.length ? `<div class="card"><div class="card-header">Change history</div><div class="card-body table-wrap"><table><thead><tr><th>When</th><th>Action</th><th>Actor</th></tr></thead><tbody>${history.map((h) => `<tr><td>${esc(new Date(h.created_at).toLocaleString())}</td><td>${esc(h.action)}</td><td>${esc(h.actor_id || '—')}</td></tr>`).join('')}</tbody></table></div></div>` : ''}`

    const nameInput = content.querySelector('[name="officialName"]')
    let dupTimer
    nameInput?.addEventListener('input', () => {
      clearTimeout(dupTimer)
      dupTimer = setTimeout(async () => {
        if (!nameInput.isConnected) return
        const name = nameInput.value.trim()
        if (name.length < 2) return
        try {
          const d = await api('/ski-resorts/admin/duplicates?name=' + encodeURIComponent(name) + (id ? '&excludeId=' + id : ''))
          const panel = $('#duplicates-panel')
          const list = $('#duplicates-list')
          if ((d.duplicates || []).length) {
            panel.style.display = 'block'
            list.innerHTML = '<ul class="duplicate-list">' + d.duplicates.map((x) => `<li><span>${esc(x.official_name)} · ${esc(x.area_name)} (${Math.round((x.similarity_score || 0) * 100)}%)</span><button type="button" class="btn btn-small btn-secondary" data-merge-target="${x.id}">Merge</button></li>`).join('') + '</ul>'
            list.querySelectorAll('[data-merge-target]').forEach((btn) => {
              btn.addEventListener('click', () => mergeResorts(id, btn.getAttribute('data-merge-target')))
            })
          } else panel.style.display = 'none'
        } catch (_) { /* ignore */ }
      }, 400)
    })

    content.querySelectorAll('[data-upload]').forEach((input) => {
      input.addEventListener('change', async (e) => {
        const files = e.target.files
        if (!files?.length || !id) return
        for (const file of files) {
          const b64 = await fileToBase64(file)
          if (!input.isConnected) return
          await api('/ski-resorts/admin/upload-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ resortId: id, type: input.getAttribute('data-upload'), image: b64, fileName: file.name }),
          })
        }
        toast('Image uploaded')
        openResortEditor(id)
      })
    })

    $('#btn-merge-resort')?.addEventListener('click', async () => {
      const targetId = prompt('Enter target resort ID to merge this resort into:')
      if (targetId) await mergeResorts(id, targetId)
    })

    $('#resort-form').addEventListener('submit', async (e) => {
      e.preventDefault()
      const fd = new FormData(e.target)
      const body = Object.fromEntries(fd.entries())
      body.aliases = String(body.aliases || '').split(',').map((s) => s.trim()).filter(Boolean)
      body.hasParking = !!fd.get('hasParking')
      body.hasRentals = !!fd.get('hasRentals')
      body.hasSkiSchool = !!fd.get('hasSkiSchool')
      body.hasSnowmaking = !!fd.get('hasSnowmaking')
      body.hasRestaurants = !!fd.get('hasRestaurants')
      body.hasHotels = !!fd.get('hasHotels')
      try {
        if (id) {
          await api('/ski-resorts/admin/resorts/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        } else {
          await api('/ski-resorts/admin/resorts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        }
        toast('Resort saved — live in mobile app on next refresh')
        switchPage('resorts')
      } catch (err) {
        if (err.name === 'AbortError') return
        toast(err.message, true)
      }
    })
  }

  async function mergeResorts(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) return
    if (!confirm('Merge source resort into target? Users will be moved.')) return
    try {
      await api('/ski-resorts/admin/merge', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceId, targetId }) })
      toast('Resorts merged')
      switchPage('resorts')
    } catch (err) {
      if (err.name === 'AbortError') return
      toast(err.message, true)
    }
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = reject
      reader.readAsDataURL(file)
    })
  }

  async function renderPending() {
    content.innerHTML = '<div class="loading">Loading requests…</div>'
    try {
      const data = await api('/ski-resorts/admin/pending?status=pending')
      const rows = data.requests || []
      content.innerHTML = `<div class="card"><div class="card-header">Pending resort requests (${rows.length})</div>
        <div class="card-body table-wrap">${rows.length ? `<table><thead><tr>
          <th>Resort</th><th>Area</th><th>Region</th><th>Country</th><th>Requested by</th><th>Date</th><th>Notes</th><th>Actions</th>
        </tr></thead><tbody>${rows.map((r) => `<tr>
          <td>${esc(r.resortName)}</td>
          <td>${esc(r.areaName || '—')}</td>
          <td>${esc(r.regionName)}</td>
          <td>${esc(r.countryName)}</td>
          <td>${esc(r.requestedBy)}</td>
          <td>${esc(new Date(r.createdAt).toLocaleDateString())}</td>
          <td>${esc(r.notes || '—')}</td>
          <td style="white-space:nowrap">
            <button class="btn btn-primary btn-small" data-approve="${r.id}">Approve</button>
            <button class="btn btn-secondary btn-small" data-reject="${r.id}">Reject</button>
            <button class="btn btn-danger btn-small" data-delete="${r.id}">Delete</button>
          </td>
        </tr>`).join('')}</tbody></table>` : '<p style="color:var(--text-muted)">No pending requests.</p>'}
        </div></div>`
      content.querySelectorAll('[data-approve]').forEach((btn) => btn.addEventListener('click', () => handleApprove(btn.getAttribute('data-approve'))))
      content.querySelectorAll('[data-reject]').forEach((btn) => btn.addEventListener('click', () => handleReject(btn.getAttribute('data-reject'))))
      content.querySelectorAll('[data-delete]').forEach((btn) => btn.addEventListener('click', () => handleDeleteRequest(btn.getAttribute('data-delete'))))
    } catch (err) {
      if (err.name === 'AbortError') return
      content.innerHTML = '<div class="card"><div class="card-body">' + esc(err.message) + '</div></div>'
    }
  }

  async function handleApprove(requestId) {
    const owner = active
    const row = await api('/ski-resorts/admin/pending?status=pending').then((d) => (d.requests || []).find((r) => r.id === requestId))
    if (!row) return
    let dupHtml = ''
    try {
      const d = await api('/ski-resorts/admin/duplicates?name=' + encodeURIComponent(row.resortName))
      if ((d.duplicates || []).length) {
        dupHtml = '<p><strong>Possible duplicates:</strong></p><ul class="duplicate-list">' + d.duplicates.map((x) => `<li><span>${esc(x.official_name)} (${Math.round((x.similarity_score || 0) * 100)}%)</span></li>`).join('') + '</ul>'
      }
    } catch (_) { /* ignore */ }

    try { current(owner) } catch { return }
    openModal('Approve request', `
      ${dupHtml}
      <div class="form-group"><label>Mode</label><select id="approve-mode">
        <option value="create">Create new resort</option>
        <option value="merge">Merge into existing</option>
        <option value="keep">Keep existing (link only)</option>
        <option value="rename">Create with new name</option>
      </select></div>
      <div class="form-group" id="target-group" style="display:none"><label>Target resort ID</label><input id="approve-target"></div>
      <div class="form-group" id="rename-group" style="display:none"><label>New name</label><input id="approve-rename" value="${esc(row.resortName)}"></div>
    `, '<button type="button" class="btn btn-primary" id="confirm-approve">Approve</button>')

    const modeEl = $('#approve-mode')
    modeEl.addEventListener('change', () => {
      const m = modeEl.value
      $('#target-group').style.display = m === 'merge' || m === 'keep' ? 'block' : 'none'
      $('#rename-group').style.display = m === 'rename' ? 'block' : 'none'
    })
    $('#confirm-approve').addEventListener('click', async () => {
      try {
        await api('/ski-resorts/admin/pending/' + requestId + '/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: modeEl.value,
            targetResortId: $('#approve-target')?.value || null,
            renameTo: $('#approve-rename')?.value || null,
          }),
        })
        $('#modal').classList.add('hidden')
        toast('Request approved')
        renderPending()
      } catch (err) {
        if (err.name === 'AbortError') return
        toast(err.message, true)
      }
    })
  }

  async function handleReject(requestId) {
    const reason = prompt('Rejection reason (required):')
    if (!reason?.trim()) return
    try {
      await api('/ski-resorts/admin/pending/' + requestId + '/reject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: reason.trim() }),
      })
      toast('Request rejected')
      renderPending()
    } catch (err) {
      if (err.name === 'AbortError') return
      toast(err.message, true)
    }
  }

  async function handleDeleteRequest(requestId) {
    if (!confirm('Delete this request?')) return
    try {
      await api('/ski-resorts/admin/pending/' + requestId, { method: 'DELETE' })
      toast('Deleted')
      renderPending()
    } catch (err) {
      if (err.name === 'AbortError') return
      toast(err.message, true)
    }
  }

  async function renderHierarchy(entity) {
    content.innerHTML = '<div class="loading">Loading…</div>'
    try {
      const data = await api('/ski-resorts/admin/' + entity)
      const rows = data[entity] || []
      content.innerHTML = `<div class="card"><div class="card-header">${entity}</div><div class="card-body table-wrap">
        <table><thead><tr>${entity === 'countries' ? '<th>ISO</th><th>Name</th><th>Active</th>' : entity === 'regions' ? '<th>Name</th><th>Slug</th><th>Country</th>' : '<th>Name</th><th>Slug</th><th>Region</th>'}</tr></thead>
        <tbody>${rows.map((r) => {
          if (entity === 'countries') return `<tr><td>${esc(r.iso_code)}</td><td>${esc(r.name)}</td><td>${r.active ? 'Yes' : 'No'}</td></tr>`
          if (entity === 'regions') return `<tr><td>${esc(r.name)}</td><td>${esc(r.slug)}</td><td>${esc(r.country_id)}</td></tr>`
          return `<tr><td>${esc(r.name)}</td><td>${esc(r.slug)}</td><td>${esc(r.region_id)}</td></tr>`
        }).join('')}</tbody></table></div></div>`
    } catch (err) {
      if (err.name === 'AbortError') return
      content.innerHTML = '<div class="card"><div class="card-body">' + esc(err.message) + '</div></div>'
    }
  }

  async function renderImport() {
    content.innerHTML = `
      <div class="card"><div class="card-header">Import resorts</div><div class="card-body">
        <p style="color:var(--text-muted);margin-bottom:1rem">Upload JSON or CSV. For OSM bulk import, run <code>node scripts/import-ski-resorts.mjs --osm</code> from the Skisterapp repo.</p>
        <input type="file" id="import-file" accept=".json,.csv,application/json,text/csv">
        <div id="import-preview" style="margin-top:1rem"></div>
        <button type="button" class="btn btn-primary" id="btn-import" disabled style="margin-top:1rem">Import</button>
        <pre id="import-report" style="margin-top:1rem;font-size:0.8rem;white-space:pre-wrap"></pre>
      </div></div>`
    let parsedRows = []
    $('#import-file').addEventListener('change', async (e) => {
      const file = e.target.files?.[0]
      if (!file) return
      const input = e.target
      const text = await file.text()
      if (!input.isConnected) return
      parsedRows = file.name.endsWith('.csv') ? parseCsv(text) : JSON.parse(text)
      if (!Array.isArray(parsedRows)) parsedRows = parsedRows.resorts || []
      const preview = await api('/ski-resorts/admin/import/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rows: parsedRows }) })
      $('#import-preview').innerHTML = '<p>' + preview.total + ' rows · ' + (preview.preview || []).filter((x) => x.valid).length + ' valid (preview)</p>'
      $('#btn-import').disabled = !parsedRows.length
    })
    $('#btn-import').addEventListener('click', async () => {
      if (!parsedRows.length || !confirm('Import ' + parsedRows.length + ' rows?')) return
      try {
        const report = await api('/ski-resorts/admin/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rows: parsedRows }) })
        $('#import-report').textContent = JSON.stringify(report.report, null, 2)
        toast('Import complete')
      } catch (err) {
        if (err.name === 'AbortError') return
        toast(err.message, true)
      }
    })
  }

  function parseCsv(text) {
    const lines = text.trim().split(/\r?\n/)
    if (lines.length < 2) return []
    const headers = lines[0].split(',').map((h) => h.trim())
    return lines.slice(1).map((line) => {
      const vals = line.split(',')
      const row = {}
      headers.forEach((h, i) => { row[h] = (vals[i] || '').trim() })
      return row
    })
  }

  async function renderAnalytics() {
    const owner = active
    content.innerHTML = '<div class="loading">Loading analytics…</div>'
    try {
      const [homeData, platformData] = await Promise.all([
        api('/ski-resorts/admin/analytics/home-resorts'),
        api('/ski-resorts/admin/analytics/platform').catch(() => null),
      ])
      current(owner)
      const rows = homeData.topHomeResorts || []
      const platform = platformData?.stats
      content.innerHTML = `
        ${platform ? `<div class="stats">
          <div class="stat"><div class="num">${platform.totalCommunities}</div><div class="lbl">Communities</div></div>
          <div class="stat"><div class="num">${platform.totalClubs}</div><div class="lbl">Clubs</div></div>
          <div class="stat"><div class="num">${platform.upcomingEvents}</div><div class="lbl">Upcoming Events</div></div>
          <div class="stat"><div class="num">${platform.gearListingsAtResorts}</div><div class="lbl">Gear at Resorts</div></div>
          <div class="stat"><div class="num">${platform.pendingReports}</div><div class="lbl">Pending Reports</div></div>
        </div>` : ''}
        <div class="card"><div class="card-header">Top 50 home Ski Networks</div><div class="card-body table-wrap">
        <table><thead><tr><th>Resort</th><th>Users</th><th>Searches</th></tr></thead>
        <tbody>${rows.map((r) => `<tr><td>${esc(r.official_name)}</td><td>${r.home_selection_count ?? 0}</td><td>${r.search_hit_count ?? 0}</td></tr>`).join('')}</tbody></table></div></div>`
    } catch (err) {
      if (err.name === 'AbortError') return
      content.innerHTML = '<div class="card"><div class="card-body">' + esc(err.message) + '</div></div>'
    }
  }

  async function renderCommunities() {
    content.innerHTML = '<div class="loading">Loading communities…</div>'
    try {
      const data = await api('/ski-resorts/admin/communities')
      const rows = data.communities || []
      content.innerHTML = `<div class="card"><div class="card-header">Resort communities (${rows.length})</div>
        <div class="card-body table-wrap">${rows.length ? `<table><thead><tr><th>Name</th><th>Resort</th><th>Members</th><th>Slug</th></tr></thead>
        <tbody>${rows.map((r) => {
          const resort = r.ski_resorts
          return `<tr><td>${esc(r.name)}</td><td>${esc(resort?.official_name || r.resort_id)}</td><td>${r.member_count ?? 0}</td><td>${esc(r.slug)}</td></tr>`
        }).join('')}</tbody></table>` : '<p style="color:var(--text-muted)">No communities yet.</p>'}</div></div>`
    } catch (err) {
      if (err.name === 'AbortError') return
      content.innerHTML = '<div class="card"><div class="card-body">' + esc(err.message) + '</div></div>'
    }
  }

  async function renderClubs() {
    content.innerHTML = '<div class="loading">Loading clubs…</div>'
    try {
      const data = await api('/ski-resorts/admin/clubs')
      const rows = data.clubs || []
      content.innerHTML = `<div class="card"><div class="card-header">Ski clubs</div><div class="card-body table-wrap">
        ${rows.length ? `<table><thead><tr><th>Name</th><th>Resort</th><th>Members</th><th>Verified</th><th>Featured</th></tr></thead>
        <tbody>${rows.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.ski_resorts?.official_name || '')}</td><td>${r.member_count ?? 0}</td><td>${r.is_verified ? 'Yes' : 'No'}</td><td>${r.is_featured ? 'Yes' : 'No'}</td></tr>`).join('')}</tbody></table>` : '<p style="color:var(--text-muted)">No clubs yet.</p>'}
      </div></div>`
    } catch (err) {
      if (err.name === 'AbortError') return
      content.innerHTML = '<div class="card"><div class="card-body">' + esc(err.message) + '</div></div>'
    }
  }

  async function renderEvents() {
    content.innerHTML = '<div class="loading">Loading events…</div>'
    try {
      const data = await api('/ski-resorts/admin/events')
      const rows = data.events || []
      content.innerHTML = `<div class="card"><div class="card-header">Resort events</div><div class="card-body table-wrap">
        ${rows.length ? `<table><thead><tr><th>Title</th><th>Resort</th><th>Type</th><th>Starts</th><th>Attendees</th></tr></thead>
        <tbody>${rows.map((r) => `<tr><td>${esc(r.title)}</td><td>${esc(r.ski_resorts?.official_name || '')}</td><td>${esc(r.event_type)}</td><td>${esc(new Date(r.starts_at).toLocaleString())}</td><td>${r.attendee_count ?? 0}</td></tr>`).join('')}</tbody></table>` : '<p style="color:var(--text-muted)">No events yet.</p>'}
      </div></div>`
    } catch (err) {
      if (err.name === 'AbortError') return
      content.innerHTML = '<div class="card"><div class="card-body">' + esc(err.message) + '</div></div>'
    }
  }

  async function renderModeration() {
    content.innerHTML = '<div class="loading">Loading moderation queue…</div>'
    try {
      const [reports, feed] = await Promise.all([
        api('/ski-resorts/admin/reports?status=pending'),
        api('/ski-resorts/admin/feed?status=approved'),
      ])
      const reportRows = reports.reports || []
      const feedRows = feed.posts || []
      content.innerHTML = `
        <div class="card"><div class="card-header">Pending reports (${reportRows.length})</div><div class="card-body table-wrap">
          ${reportRows.length ? `<table><thead><tr><th>Type</th><th>Reason</th><th>Reporter</th><th>Date</th><th></th></tr></thead>
          <tbody>${reportRows.map((r) => `<tr>
            <td>${esc(r.target_type)}</td><td>${esc(r.reason)}</td><td>${esc(r.reporter?.name || '—')}</td>
            <td>${esc(new Date(r.created_at).toLocaleDateString())}</td>
            <td><button class="btn btn-small btn-secondary" data-dismiss-report="${r.id}" data-target="${r.target_id}">Dismiss</button>
            <button class="btn btn-small btn-danger" data-hide-report="${r.id}" data-target="${r.target_id}">Hide post</button></td>
          </tr>`).join('')}</tbody></table>` : '<p style="color:var(--text-muted)">No pending reports.</p>'}
        </div></div>
        <div class="card" style="margin-top:1rem"><div class="card-header">Recent community posts</div><div class="card-body">
          ${feedRows.slice(0, 10).map((p) => `<div style="padding:0.75rem 0;border-bottom:1px solid var(--border)"><strong>${esc(p.profiles?.name || 'User')}</strong><p style="margin:0.25rem 0;font-size:0.9rem">${esc(p.content)}</p><span style="font-size:0.75rem;color:var(--text-muted)">${esc(new Date(p.created_at).toLocaleString())}</span></div>`).join('') || '<p style="color:var(--text-muted)">No posts.</p>'}
        </div></div>`
      content.querySelectorAll('[data-dismiss-report]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await api('/ski-resorts/admin/reports/' + btn.getAttribute('data-dismiss-report') + '/moderate', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'dismiss' }),
          })
          toast('Report dismissed')
          renderModeration()
        })
      })
      content.querySelectorAll('[data-hide-report]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await api('/ski-resorts/admin/reports/' + btn.getAttribute('data-hide-report') + '/moderate', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'hide', targetId: btn.getAttribute('data-target') }),
          })
          toast('Content hidden')
          renderModeration()
        })
      })
    } catch (err) {
      if (err.name === 'AbortError') return
      content.innerHTML = '<div class="card"><div class="card-body">' + esc(err.message) + '</div></div>'
    }
  }

  function renderSettings() {
    content.innerHTML = `<div class="card"><div class="card-header">Settings</div><div class="card-body">
      <p>Resort data is published immediately to the mobile app via Supabase. Changes appear after app refresh or cache expiry.</p>
      <p style="margin-top:0.75rem;color:var(--text-muted)">Admin access uses Supabase Auth + <code>LANDING_CMS_BOOTSTRAP_ADMIN_IDS</code> or Team members in SEO CMS.</p>
      <p style="margin-top:0.75rem"><a href="seo-admin.html" class="btn btn-secondary btn-small">Manage CMS team</a></p>
    </div></div>`
  }

  async function init() {
    authReady = false
    clearDashboard()
    const { signal } = requests
    try {
      // An exposed Web Locks API can still reject requests. Check actual
      // access, including storage read/write, before restoring or signing in.
      const ready = await commit(() => {
        const probe = authKey + '-check-' + crypto.randomUUID()
        for (const storage of [localStorage, sessionStorage]) {
          storage.setItem(probe, '1')
          const ok = storage.getItem(probe) === '1'
          storage.removeItem(probe)
          if (!ok || storage.getItem(probe) !== null) return false
        }
        return true
      })
      if (signal.aborted) return
      if (!ready) return loginMessage(guidance)
      const value = savedSession()
      const marker = logoutMarker(value)
      authReady = true
      if (value && (marker || sessionStorage.getItem(logoutKey) === value.sid)) {
        loginMessage(localWarning)
        return
      }
      if (marker !== null) {
        const confirmed = marker === 'confirmed' || marker.endsWith(':confirmed') ||
          sessionStorage.getItem(logoutKey + '-receipt') === marker
        if (!confirmed) loginMessage(logoutWarning)
        return
      }
      if (value) await activate(value, signal)
    } catch {
      if (!signal.aborted) {
        clearDashboard()
        loginMessage(authReady ? 'Could not restore this session. Sign in again.' : guidance)
      }
    } finally {
      if (!signal.aborted) $('#login-btn').disabled = !authReady
    }
  }

  init()
})()
