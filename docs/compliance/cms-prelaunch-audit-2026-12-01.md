# Skister CMS pre-launch audit — 2026-12-01

**Branch:** `Skister-main` `fix/production-polish` (local, not deployed)  
**Edge canonical source:** `Skisterapp/supabase/functions/server/`  
**Production project:** `ayomhapkzckbhgwxenwr` (read-only inspection via API patterns; no prod data mutations)

## P0 — Waitlist root cause

| Issue | Root cause |
|-------|------------|
| **Duplicate rows** (e.g. `sabineschmid63@yahoo.com` twice) | `GET /waitlist/all` used `kv.getByPrefix("waitlist:")`, which returned **values only** and included **`waitlist:confirm:*` index rows** that also carry an `email` field. Those stubs were coerced into fake subscriber rows. Legacy duplicate KV keys differing only by email casing could add a second row before dedupe. |
| **Invalid Date** | CMS UI read **`subscribedAt` only**. DOI v1 records expose **`createdAt` / `confirmedAt`** (and legacy rows may lack `subscribedAt`). `new Date(undefined)` → Invalid Date. |

## P0 fixes (local)

| Area | Change |
|------|--------|
| Edge `waitlist/all` | `getKeyValuesByPrefix` + `listWaitlistRecordsForAdmin` (subscriber keys only, dedupe by normalized email) + `toWaitlistAdminRow` (`subscribedAt`, `marketingEligible`, `isTest`) |
| Edge `POST /waitlist` | Idempotent: skip re-signup when **pending** and not expired (reduces orphan confirm indexes) |
| `admin.html` | Defensive dates (`Date unavailable`), status column, launch CSV exports **confirmed non-test** only, dashboard counts aligned |

## Reversible production data cleanup (owner approval required)

**Do not run against production without explicit approval.**

1. **Audit** (read-only SQL): `select key, value->>'email', value->>'status' from kv_store_080ebf84 where key like 'waitlist:%' order by key;`
2. **Orphan confirm indexes**: delete keys matching `waitlist:confirm:%` where `expiresAt` < now() and no matching subscriber key, or subscriber already `confirmed`.
3. **Legacy casing duplicates**: for each normalized email with multiple `waitlist:*@*` keys, keep the row with max `updatedAt`, **rename** winner to `waitlist:<normalized>` via copy+delete (preserve JSON value).
4. **Test subscribers**: tag or delete keys matching `isWaitlistTestEmail` heuristics; export backup first via CMS **Settings → backup**.
5. **Verify**: CMS waitlist count = unique subscriber keys; CSV export matches `marketingCount`; no duplicate emails in export.

## CMS audit matrix

| Section | Status | Notes |
|---------|--------|-------|
| Dashboard | **FIXED** (local) | Stats use `marketingEligible`; needs Edge deploy for live API |
| Waitlist | **FIXED** (local) | Duplicates + dates; export scope |
| Comments | **PASS** | Admin moderates via API; basic HTML escape on author/body; slug escape added |
| Ski Network CMS | **PASS** (code review) | Separate `resort-admin.html`; no changes this pass |
| Landing live preview | **PASS** (code review) | `landing-admin.html` + KV routes unchanged |
| Blog | **PASS** (code review) | `blog-admin.html` workflows intact; no regression edits |
| SEO & publish | **PASS** | iframe `seo-admin.html`; auth via Supabase |
| Settings / auth | **PASS** | `X-Admin-Password` on privileged routes; session in `sessionStorage` |
| Public site / blog links | **PASS** | Nav targets unchanged |

**BLOCKED without deploy:** Production CMS still serves pre-fix Edge until `npm run supabase:deploy` from Skisterapp (owner approval).

## Browser verification (2026-12-01, prod `skister.app`, authenticated CMS)

| Section | Result | Evidence |
|---------|--------|----------|
| Waitlist | **FAIL (prod)** — 10 rows, duplicate `sabineschmid63@yahoo.com`, 2× Invalid Date, 5× smoke/example addresses | `cms-waitlist-prod-evidence.png`; API: no `marketingCount` on v146 |
| Dashboard | **PARTIAL** — stats mirror broken prod waitlist API | Same session |
| Comments | **VERIFIED** — KV comment loads (`skiausruestung`, Pending, Delete) | Publish/Reject disabled (PATCH not deployed) |
| Settings | **VERIFIED** — backup UI; restore disabled by design | Copy matches Edge |
| SEO & publish | **PARTIAL** — panel + iframe link; full seo-admin not exercised | `#seo` loads |
| Landing / Blog editors | **NOT RUN** — no fixture save in this pass | Open manually post-deploy |

## Automated tests (this pass)

- `deno test waitlist_marketing.test.ts` — **8 passed**
- `node --test scripts/waitlist-cms-export.test.mjs` — **1 passed**
- `npm run verify:edge-deploy` (Skister-main) — **OK**
- Canonical mirror: Skisterapp `server/` ↔ `make-server-080ebf84/` waitlist modules — **match**

## Launch readiness

| Environment | Verdict |
|-------------|---------|
| Local code + tests | **GO** for owner review |
| Production CMS UI (pre-deploy) | **NO-GO** — v146 API + hosted `admin.html` still pre-fix |
| Production | **NO-GO** until Edge deploy + static `admin.html` publish |

## Production baseline verification (2026-12-01)

| Artifact | SHA-256 (first 16) | Notes |
|----------|-------------------|--------|
| Prod v146 (CLI download) | `28022009fe5c9808…` | **Authoritative** pre-patch bundle → `rollout-artifacts/edge-v146-production-download/` |
| `edge-rollback-2026-11-29` index | `e2d18324c009f706…` | **Not identical** to v146 (−4 KiB) |
| Release worktree patch | **4 files** vs v146: `index.ts`, `kv_store.tsx`, `waitlist_marketing.tsx`, `waitlist_routes.tsx` | |

**Accidental deploy during prep:** Edge **v147** reached production; post-deploy API shows waitlist fix (9 rows, 0 dupes, `marketingCount: 0`). Rollback: `worktrees/cms-waitlist-edge-v147/docs/ROLLBACK-v146.md`.

## Deployment steps (after approval)

1. `cd Skisterapp && npm run supabase:deploy`
2. `cd Skister-main && npm run supabase:sync-edge && npm run verify:edge-deploy`
3. Publish static CMS assets (`admin.html`) to hosting
4. CMS smoke: waitlist load, dates, single row per email, CSV export, comment moderation, backup download