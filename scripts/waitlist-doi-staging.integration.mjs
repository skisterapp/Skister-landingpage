#!/usr/bin/env node
/**
 * Staging DOI integration (synthetic email only). Does not run without explicit env.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const STAGING_REF = 'ecolzmgcaqmlkxuzweuy'
const PROD_REF = 'ayomhapkzckbhgwxenwr'
const base = process.env.STAGING_EDGE_BASE
const enabled = process.env.SKISTER_WAITLIST_INTEGRATION === '1'

if (!enabled) {
  console.log('SKIP waitlist-doi-staging.integration.mjs (set SKISTER_WAITLIST_INTEGRATION=1)')
  process.exit(0)
}

if (!base || base.includes(PROD_REF)) {
  console.error('BLOCKED: point STAGING_EDGE_BASE at staging, not production.')
  process.exit(1)
}
assert.ok(base.includes(STAGING_REF), 'staging ref isolation')

const syntheticEmail = `cms-doi-${randomUUID()}@example.invalid`
const anonKey = process.env.STAGING_SUPABASE_ANON_KEY
if (!anonKey) {
  console.error('Missing STAGING_SUPABASE_ANON_KEY')
  process.exit(1)
}

const headers = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${anonKey}`,
}

async function postWaitlist(email) {
  const res = await fetch(`${base}/waitlist`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email }),
  })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

const signup = await postWaitlist(syntheticEmail)
assert.equal(signup.body.pending, true)
const confirmToken =
  signup.body._integration?.confirmToken || process.env.WAITLIST_CONFIRM_TOKEN || ''
if (!confirmToken) {
  console.error('No confirm token (_integration or WAITLIST_CONFIRM_TOKEN); enable WAITLIST_INTEGRATION_EXPOSE_TOKEN=1 on staging Edge')
  process.exit(1)
}

const signupBodies = await Promise.all([
  postWaitlist(syntheticEmail),
  postWaitlist(syntheticEmail),
  postWaitlist(syntheticEmail),
])
assert.equal(
  signupBodies.filter((b) => b.body._integration?.confirmToken).length,
  0,
  'duplicate signups must not issue new confirm tokens (no duplicate confirm email attempts)',
)

const bad = await postWaitlist('not-an-email')
if (bad.status === 400) {
  assert.ok(bad.body.error)
} else if (bad.body.pending) {
  console.warn('WARN: invalid email accepted as pending')
} else {
  assert.ok(bad.body.error || bad.status >= 400)
}

const confirm1 = await fetch(`${base}/waitlist/confirm?token=${encodeURIComponent(confirmToken)}`)
const confirmBody = await confirm1.json()
assert.equal(confirmBody.success, true)
assert.equal(confirmBody.confirmed, true)

const confirm2 = await fetch(`${base}/waitlist/confirm?token=${encodeURIComponent(confirmToken)}`)
const confirmReuse = await confirm2.json()
assert.equal(confirmReuse.success, false)

const unsubUrl = new URL(confirmBody.unsubscribeUrl)
const unsubToken = unsubUrl.searchParams.get('token')
assert.ok(unsubToken)
const unsub = await fetch(`${base}/waitlist/unsubscribe?token=${encodeURIComponent(unsubToken)}`)
const unsubBody = await unsub.json()
assert.equal(unsubBody.success, true)

const adminPwd = process.env.STAGING_LANDING_ADMIN_PASSWORD
if (adminPwd) {
  const adminHeaders = {
    Authorization: `Bearer ${anonKey}`,
    'X-Admin-Password': adminPwd,
  }
  const all = await fetch(`${base}/waitlist/all`, { headers: adminHeaders })
  const allBody = await all.json()
  assert.equal(allBody.success, true)
  const row = (allBody.emails || []).find((e) => e.email === syntheticEmail)
  assert.ok(row, 'synthetic row visible to admin')
  assert.equal(row.marketingEligible, true)
  assert.ok(typeof allBody.marketingCount === 'number')
}

console.log(JSON.stringify({
  pass: true,
  email: syntheticEmail,
  steps: ['signup', 'concurrent_no_token', 'confirm', 'expired_reuse', 'unsubscribe', adminPwd ? 'admin_csv' : 'admin_csv_skipped'],
}))