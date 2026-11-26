# Complete broker trip payload capture

Only trip messages are captured, not authentication replies, transport headers,
cookies or gRPC trailers. JSON/XML credential keys and credentials in callback
URLs are redacted. XML values are kept as strings to preserve leading zeroes.

The latest message for each independent source is retained in a trip's
`brokerData`: TripLink TripGet, TripLink stream, MyLe REST, MyLe socket, Sentry
webhook and the standard broker webhook. Receiving an existing trip merges
that source atomically without reassigning or redispatching the trip. Identical
payloads do not cause repeated database writes.

TripLink uses protobuf. The exact single-trip message is stored as Base64,
alongside repeated wire fields and readable UTF-8 values. Unknown fields are
not assigned speculative meanings. This preserves additional broker data
without falsely claiming that passenger details not exposed by TripGet have
been decoded. This does not request a broader account scope or book trips to
reveal restricted data.

The administrator can inspect and download these payloads in both Trips and
Marketplace detail panels. List queries do not load the large payload column.
Dispatcher/financial-manager responses, mutation responses and driver offers
do not expose it; existing normalized trip details remain available.

This is a latest-per-source snapshot, not an event-history archive. Existing
trips are populated only if the broker sends them again or an existing TripLink
enrichment request retrieves them. Missing broker fields are not recovered
from placeholders or invented. Existing normalized-coordinate fallback behavior
has not been changed by this feature.

Development schema changes must be published through Replit Publish to reach
the production database. Never overwrite production data with the development
database. MyLe still requires working authorization to send new data.