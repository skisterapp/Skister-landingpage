// Mounted only in the authenticated CMS. All authorization stays on the server.
function mountReportInbox(content, api, esc) {
  const root = document.createElement('section')
  root.className = 'report-inbox'
  content.replaceChildren(root)
  const statuses = { all: 'All reports', pending: 'Pending', under_review: 'Under Review', resolved: 'Resolved', dismissed: 'Dismissed' }
  const decisions = {
    submitted: 'Report submitted', report_updated: 'Updated report received', start_review: 'Review started',
    substantiated: 'Resolved · Substantiated', no_violation: 'Dismissed · No violation',
    insufficient_evidence: 'Dismissed · Insufficient evidence', duplicate: 'Dismissed · Duplicate',
  }
  const date = value => new Date(value).toLocaleString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
  }) + ' UTC'
  const badge = status => `<span class="ri-badge ri-${esc(status)}">${esc(statuses[status])}</span>`
  const kind = message => message ? 'Message' : 'User'
  const request = body => api('/landing-cms/report-inbox', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', body: JSON.stringify(body),
  })
  let filter = 'all'
  let cursors = [null]
  let generation = 0

  root.innerHTML = `
    <div class="ri-tools"><div role="group" aria-label="Filter by status">
      ${Object.entries(statuses).map(([key, title]) =>
        `<button data-filter="${key}" aria-pressed="${key === filter}">${title}</button>`).join('')}
    </div><button class="btn btn-secondary" data-refresh><i aria-hidden="true" class="fa-solid fa-rotate-right"></i> Refresh</button></div>
    <p role="status" tabindex="-1" class="ri-notice"></p>
    <div class="ri-layout">
      <section class="card ri-queue" aria-label="Reports"></section>
      <section class="card ri-detail" aria-label="Case details" tabindex="-1" hidden></section>
    </div>`
  const find = sel => root.querySelector(sel)
  const queue = find('.ri-queue')
  const panel = find('.ri-detail')
  const notice = find('.ri-notice')
  const current = n => root.isConnected && n === generation
  function clearDetail() {
    panel.replaceChildren()
    panel.hidden = true
    root.querySelectorAll('[aria-current]').forEach(row => row.removeAttribute('aria-current'))
  }
  function failed(error) {
    clearDetail()
    queue.replaceChildren()
    notice.textContent = ({
      401: 'Session expired. Sign in again.', 403: 'You need reviewer approval to open this inbox.',
      404: 'Case unavailable. Refresh the inbox.', 409: 'This case changed. Refresh, open the case and confirm the current evidence before deciding.',
    })[error.status] || 'Unable to confirm the latest state. Refresh before trying again.'
    notice.focus()
  }
  async function load(selected, confirmation = '') {
    const n = ++generation
    clearDetail()
    queue.replaceChildren()
    notice.textContent = 'Loading reports…'
    try {
      const { items, more } = await request({ action: 'list', status: filter === 'all' ? null : filter, ...cursors.at(-1) })
      if (!current(n)) return
      notice.textContent = confirmation
      queue.innerHTML = `<div class="ri-head"><strong>Mobile reports</strong><span>Newest first</span></div>
        ${items.map(row => `<button class="ri-row" data-id="${esc(row.id)}">
          <span class="ri-icon"><i aria-hidden="true" class="fa-regular fa-${row.kind === 'message' ? 'message' : 'user'}"></i></span>
          <span><strong>${kind(row.kind === 'message')} report</strong>
          <small>#${esc(row.id.slice(0, 8))}</small></span>
          ${badge(row.status)}<time>${date(row.submitted_at)}</time>
          <i aria-hidden="true" class="fa-solid fa-chevron-right"></i>
        </button>`).join('') || '<p class="card-body">No reports on this page.</p>'}
        <div class="ri-pager"><span>Page ${cursors.length}</span>
          <button class="btn btn-secondary btn-small" data-prev ${cursors.length === 1 ? 'disabled' : ''}>Previous</button>
          <button class="btn btn-secondary btn-small" data-next ${more ? '' : 'disabled'}>Next</button>
        </div>`
      find('[data-prev]').onclick = () => { cursors.pop(); load() }
      find('[data-next]').onclick = () => {
        const last = items.at(-1)
        cursors.push({ before: last.submitted_at, cursor: last.id })
        load()
      }
      queue.querySelectorAll('[data-id]').forEach(row => {
        row.onclick = () => openCase(row)
        if (row.dataset.id === selected) openCase(row, confirmation)
      })
    } catch (error) { if (current(n)) failed(error) }
  }
  async function openCase(row, confirmation = '') {
    const n = ++generation
    clearDetail()
    row.setAttribute('aria-current', 'true')
    notice.textContent = 'Opening case…'
    try {
      const data = await request({ action: 'detail', id: row.dataset.id })
      if (!current(n)) return
      notice.textContent = confirmation
      const { id, version, status, message_id: message, review_token: reviewToken } = data
      if (id !== row.dataset.id || !/^[0-9a-f]{64}$/.test(reviewToken)) throw new Error('Review unavailable')
      panel.hidden = false
      panel.innerHTML = `
        <div class="ri-head"><strong>${kind(message)} report #${esc(id.slice(0, 8))}</strong>
          <button class="btn-icon" aria-label="Close case"><i aria-hidden="true" class="fa-solid fa-xmark"></i></button></div>
        <div class="card-body">
          <div class="ri-meta">${badge(status)}<time>${date(data.submitted_at)}</time></div>
          <h2>Reason for reporting</h2><p class="ri-evidence" dir="auto">${esc(data.reason)}</p>
          ${message ? `<h2>Reported message</h2><p class="ri-evidence ri-message" dir="auto">${esc(data.message || 'Message text unavailable')}</p>` : ''}
          <details><summary>Case and account IDs</summary>
            Case <code>${esc(id)}</code>Report <code>${esc(data.report_id)}</code>
            Reporter <code>${esc(data.reporter_id)}</code>Reported account <code>${esc(data.target_id || 'Unavailable')}</code>
            ${message ? `Message <code>${esc(message)}</code>` : ''}</details>
          ${status === 'pending' || status === 'under_review' ? `
            <form>
              ${status === 'pending' ? '' : `<label for="ri-decision">Decision</label>
                <select required id="ri-decision">
                  <option value="">Choose an outcome</option>
                  <option value="substantiated">Resolve · Substantiated</option>
                  <option value="no_violation">Dismiss · No violation</option>
                  <option value="insufficient_evidence">Dismiss · Insufficient evidence</option>
                  <option value="duplicate">Dismiss · Duplicate</option>
                </select>
                <label class="ri-confirm"><input type="checkbox" required> I reviewed the current evidence for this decision.</label>`}
              <button class="btn btn-primary">${status === 'pending' ? 'Start review' : 'Save decision'}</button>
              <small>Changes affect this case only. Accounts and messages stay unchanged.</small>
            </form>` : ''}
          <h2>Activity${version > data.history.length ? ' · Last ' + data.history.length : ''}</h2>
          <ol>${data.history.map(h => `<li><strong>${esc(decisions[h.decision])}</strong>
            <small>${date(h.changed_at)}</small>
            ${h.actor ? `<small>Reviewer <code>${esc(h.actor)}</code></small>` : ''}</li>`).join('')}</ol>
        </div>`
      panel.querySelector('.btn-icon').onclick = () => { clearDetail(); row.focus() }
      const form = panel.querySelector('form')
      if (form) form.onsubmit = async event => {
        event.preventDefault()
        if (!current(n) || form.querySelector('button').disabled) return
        if (!form.reportValidity()) return
        const decision = form.querySelector('select')?.value || 'start_review'
        root.querySelectorAll('button,select,input').forEach(el => { el.disabled = true })
        notice.textContent = 'Saving…'
        try {
          const saved = await request({ action: 'decide', id, version, decision, reviewToken })
          const expected = decision === 'start_review' ? 'under_review' : decision === 'substantiated' ? 'resolved' : 'dismissed'
          if (saved.version !== version + 1 || saved.status !== expected) throw new Error('Unconfirmed decision')
          if (current(n)) load(id, 'Case updated to ' + statuses[saved.status] + '.')
        } catch (error) { if (current(n)) failed(error) }
        finally { root.querySelectorAll('[data-filter],[data-refresh]').forEach(el => { el.disabled = false }) }
      }
      panel.focus({ preventScroll: true })
      if (window.innerWidth <= 1150) panel.scrollIntoView({ block: 'start' })
    } catch (error) { if (current(n)) failed(error) }
  }
  root.querySelectorAll('[data-filter]').forEach(btn => {
    btn.onclick = () => {
      filter = btn.dataset.filter
      root.querySelectorAll('[data-filter]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)))
      cursors = [null]
      load()
    }
  })
  find('[data-refresh]').onclick = () => { cursors = [null]; load() }
  load()
}
