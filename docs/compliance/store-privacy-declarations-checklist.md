# Store privacy declarations — owner checklist (local)

**Do not submit to App Store Connect / Play Console until owner approves.**  
**Do not modify vendor SDK `PrivacyInfo.xcprivacy` files** — declare Skister’s **app-level** labels to match actual behaviour.

## Declared behaviour (Skister + RevenueCat SDK)

| Data type | Collected? | Linked to user? | Used for tracking? | Purpose |
| --- | --- | --- | --- | --- |
| User ID | Yes | **Yes** (Supabase UUID → RC `app_user_id`) | No | App functionality, account management |
| Purchase history | Yes | **Yes** | No | App functionality (Premium entitlements) |
| Payment info | No (Apple/Google) | — | — | — |
| Email in RC | No (Skister does not set RC attributes) | — | — | — |

RevenueCat’s bundled manifest (`RevenueCat_RevenueCat.bundle/PrivacyInfo.xcprivacy`) marks purchase history as **not linked** — that reflects the SDK default label. **Skister’s App Privacy / Data Safety forms must reflect account-linked processing** because `Purchases.logIn({ appUserID: supabaseUuid })` links purchases to the Skister account.

## Dashboard record (2026-11-30)

| Store | What was on screen |
| --- | --- |
| Apple App Store Connect app `6805952550` | Login wall. `authResult=FAILED`. Email field prefilled `skister.app@gmail.com`. Privacy nutrition labels were not readable. |
| Google Play `com.skister.app`, app `4972214573769530284`, developer `8048510549697778948` | Data safety questionnaire is **Step 1 of 5, Overview**, with Next / Save draft / Discard changes. No completed declaration was shown. |

## Apple App Privacy (App Store Connect)

Owner must verify against release build:

- [ ] **Purchase History** — Collected, **Linked to Identity**, App Functionality, not used for tracking  
- [ ] **User ID** — Collected, **Linked to Identity**, App Functionality (if prompted separately from purchase history)  
- [ ] Third-party SDK disclosure includes RevenueCat (subscription management)  
- [ ] Align with AdMob/Firebase declarations already in app (ads separate from RC)  
- [ ] Privacy Policy URL: `https://skister.app/privacy.html` (post legal sync deploy)

**Note:** No app-level `PrivacyInfo.xcprivacy` in `ios/App` today — only third-party bundles. Consider adding **Skister** app manifest in a future release if Apple requires first-party declaration; not part of this remediation (no rebuild authorized).

## Google Play Data Safety

- [ ] **Purchase history** — Yes, collected, shared with RevenueCat processor, not sold  
- [ ] **User IDs** — Yes, account linking for subscriptions  
- [ ] **Data encryption in transit** — Yes  
- [ ] **Deletion mechanism** — In-app delete + `account-deletion.html`; RC erasure server-side  
- [ ] Document that users must cancel Play subscription separately (Data safety “delete account” does not cancel billing)

## SDK manifest reconciliation (read-only audit)

| Source | Purchase history linked? | Skister action |
| --- | --- | --- |
| RevenueCat bundle manifest | `NSPrivacyCollectedDataTypeLinked: false` | **Do not edit vendor file**; override in **store forms** |
| Skister `AuthContext` + `revenuecat.ts` | Linked in practice | Store forms **Linked = true** |

## Dashboard verification (RevenueCat — owner only)

- [ ] Confirm Skister project exists and apps (iOS/Android) use production `appl_` / `goog_` keys  
- [ ] Webhook URL and `REVENUECAT_WEBHOOK_AUTHORIZATION` match production Edge  
- [ ] No unintended **third-party integrations** or **AI / Paywalls AI** features enabled  
- [ ] Review **Customer attributes** — ensure no email/name auto-sync enabled  
- [ ] After deploy: test sandbox delete account → RC dashboard customer absent after erasure (owner QA)

## Evidence to retain after release

- Screenshot of App Privacy labels  
- Screenshot of Data Safety form  
- DPA acceptance note + subprocessor notification subscription confirmation