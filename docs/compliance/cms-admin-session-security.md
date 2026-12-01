# CMS admin authentication (pre-launch review)

## Current model

- `admin.html`, `landing-admin.html`, and `blog-admin.html` store the **plaintext admin password** in `sessionStorage` (`landingAdminPassword`) after successful `POST /landing-admin-verify`.
- Every privileged CMS call sends `X-Admin-Password` (same value). There is **no short-lived session token** issued by the Edge function today; verify returns only `{ ok: true }`.

## Risks

- **XSS on skister.app** can read `sessionStorage` and exfiltrate the password until logout.
- Password survives **tab refresh** (by design for `tryRestoreAdminSession`) but is cleared on explicit logout.
- No rotation or expiry independent of password change.

## Backend capability

- `landing-admin-verify` and `checkLandingAdminPassword` support password check only — **no JWT/HMAC session API** for static CMS editors without a new Edge + client contract.
- `seo-admin` uses **Supabase Auth** (separate path); not a drop-in replacement for landing/blog admin headers.

## Constraints for launch

- Do **not** add `localStorage`, cookies with password, or longer-lived secrets without a designed migration.
- Session restore fix (`tryRestoreAdminSession` + re-verify) is correct for current model; keep fail-closed on 401.

## Scoped migration (separate approval, post-launch or dedicated RC)

1. Edge issues **short-lived signed token** (e.g. 15–60m) after verify; CMS sends `Authorization: Bearer <token>`.
2. Remove password from `sessionStorage`; keep password only in memory during login form submit.
3. Optional refresh via httpOnly cookie on CMS origin only if same-site deployment allows.
4. Rotate signing secret via Supabase env; no password in KV for API calls.

Until that RC is approved, treat CMS as **password-in-sessionStorage** and prioritize XSS hygiene and CSP on admin surfaces.