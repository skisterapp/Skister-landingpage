# RevenueCat — processor record (Art. 28 GDPR)

**Status:** Local draft — not filed with supervisory authority.  
**Controller:** Benjamin Fritz, trading as digital lokal, Justinus-Kerner-Str. 22/1, 72622 Nürtingen, Deutschland (published Impressum at skister.app, 2026-11-30). VAT DE316471344. Privacy contact privacy@skister.app. Operator of skister.app / com.skister.app.

## Processor identity

| Field | Value |
| --- | --- |
| Processor | RevenueCat, Inc. |
| Address | 1032 E Brandon Blvd #3003, Brandon, FL 33511, USA |
| Contact | compliance@revenuecat.com |
| Services | In-app subscription management, entitlement validation, purchase webhooks, REST API |

## Skister processing context

| Item | Detail |
| --- | --- |
| Purpose | Premium subscription entitlement for Skister mobile apps |
| Legal basis (controller) | Art. 6(1)(b) GDPR — contract; Art. 6(1)(f) GDPR — fraud/service integrity where applicable |
| Art. 28 | RevenueCat processes as processor under [RevenueCat DPA](https://www.revenuecat.com/dpa) incorporated into the commercial agreement by use of the service |
| Categories of data subjects | Skister registered users who use Premium |
| Categories of personal data | Supabase user UUID as `app_user_id`; purchase/subscription/transaction metadata; product IDs; entitlement state; technical data per DPA Annex 1B (store receipts, device/store identifiers, IP, country/region, locale). Skister does **not** configure optional RC subscriber attributes (email, name, phone). |
| Special categories | None (per DPA; must not be submitted) |
| Retention (processor) | Per DPA §7: export window 30 days post-termination; deletion from production systems within 60 days; backups per rotation (~90 days) |
| Subprocessors | [revenuecat.com/subprocessors](https://www.revenuecat.com/subprocessors) — **30 days’ advance notice** before a new subprocessor processes data; **15-day objection window after notice** (DPA §3) |

## DPA versioning & acceptance (do not conflate)

| Concept | Value | Notes |
| --- | --- | --- |
| **DPA effective / published** | November 2026 (per [revenuecat.com/dpa](https://www.revenuecat.com/dpa) “Effective: November 2026”) | Version on website supersedes prior versions |
| **Controller acceptance date** | _[owner: record date first use of RC after Nov 2026 DPA or explicit acceptance]_ | Acceptance is by using Application Services per DPA preamble — document internally when Skister acknowledged the Nov 2026 update |

## AI sub-processors (RevenueCat list, Nov 2026)

Listed on RC subprocessor page for **RevenueCat’s own operations and product features**, including internal support (e.g. Anthropic, OpenAI, Cursor) — not only optional Skister-enabled AI features. Skister does **not** enable RC AI product features in app code; RC may still use AI sub-processors for **their** processing of Skister data per DPA §3 safeguards (no training on customer personal data per DPA).

**Dashboard record (Skister `b094e424`, 2026-11-30):** Project settings → AI features shows Rico access **Read & write with permission**. Active integration is **Webhooks** only. Account notifications: developer emails for failing integrations are on for all projects and for Skister. The notifications page has no subprocessor-list subscription control, and the activity inbox was empty. DPA acceptance date is not shown there.

## Technical measures (summary)

- Client: `@revenuecat/purchases-capacitor`; `logIn` with Supabase UUID only.  
- Server: webhook HMAC/header auth; entitlement via RPC; subscriber erasure on account delete (`eraseRevenueCatSubscriberWithVerification`).  
- Erasure verification: API v1 repeat **DELETE** until **404** (not GET subscriber).

## Related files

- Privacy copy: `Skisterapp/src/app/lib/legal-documents.ts`  
- Erasure: `Skisterapp/supabase/functions/server/account_deletion_rc.ts`  
- TIA: `revenuecat-transfer-impact-assessment.md`  
- Store labels: `store-privacy-declarations-checklist.md`