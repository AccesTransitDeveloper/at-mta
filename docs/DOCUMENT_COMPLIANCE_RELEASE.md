# Driver document access — coordinated release

## Scope

Document-only checks. Veriff, automatic face matching and liveness are **not
implemented or required** in this release. The selfie remains a profile photo,
not proof of identity. No biometric API keys are needed.

- New registrations retain recognized expiration dates in the server's
  application check report, and send them to CRM.
- Complete, readable, non-expired documents and successful TLC/FHV checks may
  allow `temporary_regular`: ordinary taxi trips, never MTA, until CRM review.
  Insurer confirmation is deferred to staff; this status does not claim that a
  photograph establishes active coverage.
- Unreadable/mismatched documents, unknown dates, registry outages and
  incomplete submission do not grant temporary permission.
- CRM approval must refer to the **current** file for every required document.
  Rejection/suspension revokes access. Staff may resolve OCR uncertainty by
  verifying current documents and their expiration dates.
- `full` enables the normal full-approval path. Vehicle, city, background,
  consent, MTA onboarding and other operational requirements remain separate.
- An NYC-calendar day before the earliest required expiry, new work is blocked.
  Active/accepted trips are preserved. Renewal and Support remain available.
- Replacement files are rechecked server-side and sent back to CRM for review.
  A new image or a client-side flag alone never extends eligibility.
- Previously completed, unversioned accounts are not silently re-enrolled.

## Deploy together

1. CRM: deploy the authenticated review route, current verified file references
   and expiry dates, and driver/document rejection handling.
2. Hosted registration: deploy this artifact's web and onboarding API services.
3. Core: deploy document-compliance routes and gates, model field and durable
   Bull worker together with the prerequisite Driving Time implementation.
4. MTA: deploy the updated Core-readiness and background offer/acceptance gates
   together with its prerequisite Driving Time implementation.
5. Build and distribute the updated **fluttermta** driver client, not the Expo
   prototype. Existing installed apps do not receive native changes from a web
   publication.

Do not merge or publish these services independently and assume the feature is
live. Main branches and production have not been changed by this document.

## Server configuration

Configure one new strong shared secret, at least 32 bytes, in a secure secret
store on **hosted registration and Core**:

- `AT_DRIVER_COMPLIANCE_KEY` — identical server-only value on both services.
  Never put it in Flutter, browser code, a build-time define, a URL or Git.
- Core only: `AT_DRIVER_COMPLIANCE_BASE_URL` — the published registration API's
  `/internal` base, including the registration artifact's path. Obtain and
  confirm the actual published service address before configuring it.

Existing CRM ingestion configuration remains server-only. Missing service
configuration fails closed; do not ship the new Core/native gates before the
services and secret are ready.

Core's existing Firebase service account and registered native device token are
required for actual push delivery. Run the main Bull scheduler and Redis.
`driverDocuments` scans managed registrations every 15 minutes, including
offline drivers, with durable sent receipts per document, expiry and threshold.
It sends the 30-day and 14-day reminders and a one-day restriction notice,
retrying provider failures. After downtime it sends the nearest remaining
milestone rather than stale earlier reminders. A Firebase acceptance is not a
guarantee the OS displayed a notification; permission and OS policy still apply.

## Rollout checks

- New, pending and CRM-approved applications; rejection/suspension.
- OCR/registry/CRM outage: no permission gain.
- Ordinary provisional trips work; MTA and other business types stay closed.
- One-day boundary uses America/New_York, including leap dates.
- New offers and stale offer acceptance stop; a current ride can finish.
- Re-upload an expired document; unreadable replacement stays restricted;
  confirmed new date restores only the appropriate provisional/review state.
- Verify pushes with the app closed on real Android/iOS devices; no actual
  device delivery or native production rollout is established by unit tests.

Full Core dependency installation/build and real Core/CRM/Firebase end-to-end
deployment must be checked in the release environment. Pure logic tests and
syntax checks are not substitutes for those release checks.
