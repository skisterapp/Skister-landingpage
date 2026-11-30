# Transfer Impact Assessment — RevenueCat (USA)

**Status:** Local draft for Art. 46 GDPR / UK IDTA documentation.  
**Transfer:** EEA/UK/Swiss Skister users → RevenueCat, Inc. (USA).

## 1. Description of transfer

- **Exporter:** Skister (controller).  
- **Importer:** RevenueCat, Inc. (processor).  
- **Data:** See processor register.  
- **Mechanism:** EU Standard Contractual Clauses (Module 2/3) in RevenueCat DPA §11; UK IDTA; Swiss FADP amendments per DPA.  
- **Frequency:** Continuous during Premium use and webhook/sync operations.

## 2. Laws in destination country

- US federal/state privacy laws apply; no comprehensive federal adequacy for the EU.  
- Skister relies on **SCCs + DPA** rather than adequacy decision.

## 3. Supplementary measures (Skister)

| Measure | Implementation |
| --- | --- |
| Data minimisation | No RC email/name attributes; UUID-only `app_user_id` |
| Purpose limitation | Entitlements and subscription state only |
| Access control | Secret API key server-side only; public SDK keys in app |
| Erasure | Verified RC subscriber delete on account deletion |
| Recreation prevention | `deletion_status` blocks webhook/sync entitlement writes |

## 4. RevenueCat contractual / technical safeguards (rely on DPA)

- Art. 28 processor terms; subprocessor list + 30-day prior notice + 15-day objection.  
- Security measures Annex 2; breach notification.  
- SCCs with Irish governing law (EU), England/Wales (UK extension).  
- AI sub-processors: contractual prohibition on training/fine-tuning on customer personal data for enabled AI features.

## 5. Residual risk

- **Medium-low** for subscription metadata given minimisation and SCCs.  
- **Higher** if owner enables optional RC integrations that expand data categories — dashboard review required.

## 6. Decision

Proceed with RevenueCat processing under executed DPA + SCCs, subject to:

1. Owner records **acceptance date** separately from DPA **effective date**.  
2. Owner subscribes to RC subprocessor notifications or quarterly review of subprocessors list.  
3. Privacy policy disclosures published (Nov 2026 legal update).