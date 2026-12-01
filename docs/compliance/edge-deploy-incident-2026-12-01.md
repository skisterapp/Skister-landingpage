# P0 — Accidental production Edge deploy (2026-12-01)

## Incident

During CMS waitlist release **prep** in worktree `cms-waitlist-edge-v147`, `deploy-edge-function.js` invoked `supabase functions deploy` without owner approval. Production moved **v146 → v147** (`ezbr_sha256` `f23daa66…` → `f3b79881…`).

## Root cause

1. Deploy script **defaulted to deploy** when `--sync-only` / `SKISTER_EDGE_SYNC_ONLY=1` was absent or not applied to the invoked script path.
2. Worktree prep used `node scripts/deploy-edge-function.js` with env that did not block deploy (Skisterapp script treated “not sync-only” as deploy).
3. No secondary **human approval** env flag.

## Blast radius

Measured bundle delta vs v146 download: **4 modules** (`index.ts`, `kv_store.tsx`, `waitlist_marketing.tsx`, `waitlist_routes.tsx`). Waitlist admin dedupe + pending signup idempotency. Owner decision: **keep v147**.

## Prevention (shipped locally, not deployed)

| Control | Behavior |
|---------|----------|
| Default | **Sync only**; exit 0; no `supabase functions deploy` |
| Deploy | Requires `--deploy --confirm-production --project-ref ayomhapkzckbhgwxenwr` **and** `SKISTER_EDGE_DEPLOY_APPROVED=1` |
| Dry run | `SKISTER_EDGE_DEPLOY_DRY_RUN=1` for CI/pre-flight |
| Legacy escape hatch | `SKISTER_EDGE_ALLOW_LEGACY_DEPLOY=1` (discouraged) |
| Tests | `edge-deploy-guard.test.mjs`, `deploy-edge-function.no-deploy.test.mjs` |

## Authorized deploy (future)

```bash
cd Skisterapp   # or Skister-main with canonical path
SKISTER_EDGE_DEPLOY_APPROVED=1 npm run supabase:deploy
```

## Rollback artifact (retained)

`rollout-artifacts/edge-v146-production-download/` — v146 CLI download; not auto-applied (owner kept v147).

## Residual bypass paths (documented)

| Path | Risk |
|------|------|
| `Skister-main/build/prod-auth-pages-deploy/package.json` | Direct `supabase functions deploy` (artifact tree; not wired to guarded `npm run supabase:deploy` in root) |
| `Skister-landingpage/package.json` | Legacy copy + direct deploy |
| Old worktrees / checkpoints | Unguarded `supabase:deploy` scripts |

Primary **Skisterapp** and **Skister-main** root `package.json` entries use guarded `deploy-edge-function.js`.