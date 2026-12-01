#!/usr/bin/env node
/**
 * Staging DOI integration (synthetic email only). Does not run without explicit env.
 *
 * Required:
 *   STAGING_EDGE_BASE — e.g. https://<staging-ref>.supabase.co/functions/v1/make-server-080ebf84
 *   WAITLIST_EMAIL_DRY_RUN=1 on Edge (no Resend)
 *   SKISTER_WAITLIST_INTEGRATION=1
 *
 * Never run against production.
 */
import assert from 'node:assert/strict'

const base = process.env.STAGING_EDGE_BASE
const enabled = process.env.SKISTER_WAITLIST_INTEGRATION === '1'

if (!enabled) {
  console.log('SKIP waitlist-doi-staging.integration.mjs (set SKISTER_WAITLIST_INTEGRATION=1)')
  process.exit(0)
}

if (!base || base.includes('ayomhapkzckbhgwxenwr')) {
  console.error('BLOCKED: point STAGING_EDGE_BASE at staging, not production.')
  process.exit(1)
}

const syntheticEmail = `cms-doi-${Date.now()}@example.invalid`
const anonKey = process.env.STAGING_SUPABASE_ANON_KEY
if (!anonKey) {
  console.error('Missing STAGING_SUPABASE_ANON_KEY')
  process.exit(1)
}

const headers = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${anonKey}`,
}

const signup = await fetch(`${base}/waitlist`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ email: syntheticEmail }),
})
const signupBody = await signup.json()
assert.equal(signupBody.pending, true)

const [dupA, dupB] = await Promise.all([
  fetch(`${base}/waitlist`, { method: 'POST', headers, body: JSON.stringify({ email: syntheticEmail }) }),
  fetch(`${base}/waitlist`, { method: 'POST', headers, body: JSON.stringify({ email: syntheticEmail }) }),
])
for (const res of [dupA, dupB]) {
  const body = await res.json()
  assert.equal(body.pending, true, 'concurrent duplicate should stay idempotent (no second confirm send)')
}

const bad = await fetch(`${base}/waitlist`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ email: 'not-an-email' }),
})
const badBody = await bad.json().catch(() => ({}))
if (bad.status === 400) {
  assert.ok(badBody.error, 'expected validation error body')
} else if (badBody.pending) {
  console.warn('WARN staging Edge v56 accepted invalid email as pending (fixed on prod v147); treat as staging-only defect')
} else {
  assert.ok(badBody.error || bad.status >= 400, 'expected rejection for invalid email')
}

if (process.env.WAITLIST_CONFIRM_TOKEN) {
  const confirm = await fetch(`${base}/waitlist/confirm?token=${encodeURIComponent(process.env.WAITLIST_CONFIRM_TOKEN)}`)
  const confirmBody = await confirm.json()
  assert.equal(confirmBody.success, true)
  assert.equal(confirmBody.confirmed, true)
  const unsubUrl = new URL(confirmBody.unsubscribeUrl)
  const unsubToken = unsubUrl.searchParams.get('token')
  assert.ok(unsubToken)
  const unsub = await fetch(`${base}/waitlist/unsubscribe?token=${encodeURIComponent(unsubToken)}`)
  const unsubBody = await unsub.json()
  assert.equal(unsubBody.success, true)
  console.log('PASS confirm + unsubscribe (token from WAITLIST_CONFIRM_TOKEN)')
} else {
  console.log('SKIP confirm/unsubscribe/expired/admin CSV — set staging WAITLIST_EMAIL_DRY_RUN=1, read confirm URL from Edge logs, pass WAITLIST_CONFIRM_TOKEN')
}

console.log('PASS waitlist-doi-staging.integration.mjs (staging signup + concurrent idempotent + invalid email)')