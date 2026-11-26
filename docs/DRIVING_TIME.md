# Combined AT / MTA driver passenger-time limit

## Status

Review branch only; no production database migration or deployment is performed.
Companion Flutter/Core patch:
https://github.com/AccesTransitDeveloper/fluttermta/tree/at-driver-driving-time

The authoritative allowance is calculated and persisted by Core. This service
exports its driver-scoped passenger intervals and availability, then asks Core
for the combined eligibility decision. It does not grant a second MTA allowance.

## Rules

- Count only time from `trip_started` until `trip_completed` or `cancelled`.
- Core unions MTA and ordinary passenger intervals: overlap/shared rides count once.
- The allowance is 10 passenger hours. An exhausted allowance remains blocked
  until 8 uninterrupted hours offline, even if old hours leave the 24h window.
- Eight uninterrupted hours offline in **both** services restore the allowance,
  including after only 5 passenger hours. No weekly 60h limit is introduced.
- Never stop or cancel an accepted trip because the allowance was exhausted.
  Its GPS updates and repeated acceptance acknowledgement remain available.
- Block new matching candidates, reservations, offer retrieval and acceptance.
  The admin offered-trip acceptance path uses the same decision.
- Offline requests remain possible during a Core outage. New work fails closed
  if the combined decision cannot be verified; existing accepted GPS is preserved.

## Persistent accounting

`docs/migrations/driving-time.sql` adds a passenger-interval table and an offline
transition timestamp. PostgreSQL triggers record server time in the same
transaction as the trip/availability update, including broker and admin writers.
Rollback rolls accounting back too. Repeated status updates do not restart a
passenger interval or a break. Invalid backwards/reassignment transitions fail.
Passenger intervals remain even if an operational trip is removed.

Passenger start captures the real driver's plate/TLC license snapshot for the
Waybill. Unknown historical fields/capacity are not guessed. The export contains
no passenger phone, broker payload, credentials or push token. Core chooses the
current or latest completed ride across both systems and supplies
Accessible Transit LLC (B03669).

The existing startup/retry scheduler also checks online/occupied MTA drivers
every 30 seconds. An exhausted driver without an accepted trip is made offline.
Core's durable Bull worker sends the existing auto-offline event and a retryable,
once-per-rest-cycle FCM notification. Restarting MTA can delay its periodic scan,
but cannot erase intervals or bypass synchronous offer/acceptance checks.
OS notification delivery is not proven by a successful FCM API request.

## Server-to-server configuration

Configure outside source control, only on the two servers:

| Server | Setting | Meaning |
| --- | --- | --- |
| Both | `DRIVING_TIME_SYNC_SECRET` | Same cryptographically random secret, at least 32 bytes |
| Core | `MTA_DRIVING_TIME_BASE_URL` | HTTPS origin of this MTA service |
| MTA | `CORE_DRIVING_TIME_STATUS_URL` | Full HTTPS URL of Core's `/api/driver/internal/driving-time/status` route; confirm its mounted prefix |

No mobile bearer token is stored for a worker and no shared secret goes in
Flutter. Configuration is required: there is intentionally no “assume zero
hours” or “allow if Core is down” fallback.

`POST /api/internal/driving-time/history` and `/waybill` require a body containing
only `{ "driverId": "<Core driver ObjectId>" }`, and the headers
`X-AT-Duty-Time` (Unix milliseconds) and `X-AT-Duty-Signature` (lowercase hex).
The signature is HMAC-SHA256 over UTF-8:

```
v1\nPOST\n<exact URL pathname>\n<timestamp>\n<driverId>
```

Both headers are required; altered identities/paths and timestamps more than
30 seconds from server time are rejected. Keep server clocks synchronized.
Use TLS; do not enable redirects to another host. The internal endpoints are
not authenticated by an administrator cookie or by a mobile driver's token.
Their read-only proofs are not a replacement for the shared secret.

## Coordinated release

1. Review both branches and build the **complete** Core checkout with the
   companion patch. Its partial workspace mirror is not a replacement repository.
2. Back up the existing MTA database. Inspect real passenger history in staging.
   The SQL migration refuses to proceed if an occupied legacy trip or a
   completed trip in the previous 24h has no accounting interval. Let an
   occupied trip finish on the old version, and reconcile historical intervals
   from authoritative event timestamps. Alternatively schedule a clean cutover
   after that history is outside the window. Never invent timestamps or mark
   drivers rested to bypass the check. Do not apply this migration with a real
   passenger still in an unreconciled legacy trip.
3. Apply the additive SQL migration with the normal reviewed migration process.
   It runs in a transaction; a failed cutover check rolls it back. Do not use a
   destructive schema push or discard the interval table when rolling back code.
4. Configure the shared secret/peer URLs, then release the MTA and Core changes
   in a coordinated window with new dispatch paused. Deploy both workers.
   Incompatibility or missing settings intentionally prevents new orders.
5. With disposable staging drivers, verify combined threshold, cross-service
   offline interruption, accepted-trip completion, restart and outages.
   Verify real Android/iOS notification permission/background delivery.
6. Only then release the Flutter update. This branch does not publish any server
   or build/distribute an APK/IPA.

## Verification

The schema is additive and existing dependency versions/lockfile are preserved.
Run codegen after OpenAPI changes, then typecheck/build the server.
New protocol tests mock Core responses and never contact the public Core API.
The PostgreSQL test is deliberately skipped unless `AT_DUTY_ISOLATED_DB=1`:
run it only with `NODE_ENV=test` and `DATABASE_URL` pointing to a newly created,
private disposable PostgreSQL database. It creates its own fixture tables and
must never run against development/production driver data.

```
pnpm --filter @workspace/api-spec run codegen
pnpm --filter @workspace/api-server run typecheck
pnpm --filter @workspace/api-server run build
```
