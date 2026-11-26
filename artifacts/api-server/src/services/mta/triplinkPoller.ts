/**
 * TripLink Marketplace Poller
 *
 * Every POLL_INTERVAL_MS we call TripLink's gRPC-Web API to fetch today's
 * Marketplace trips and import any new ones into our DB, then run the
 * matching engine on them.
 *
 * We use a unary (request/response) gRPC call instead of the streaming
 * FleetNotificationStream because Node's built-in fetch does not support
 * HTTP/2 which gRPC streaming requires.
 */

import { db, mtaTripsTable } from '@workspace/db';
import { brokerSnapshot, captureTripProtobuf } from './brokerPayload.js';
import { recordBrokerPayload } from './brokerPayloadStore.js';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger.js';
import { startMatchingFlow } from './matchingEngine.js';
import { getDefaultCopayCents } from './paymentBreakdown.js';
import {
  TRIPLINK_API_BASE,
  tripLinkHeaders,
  encodeGrpcWebText,
  encodeStringField,
  encodeVarintField,
  extractFrames,
  decodeRawProto,
  fieldAsString,
  fieldAsNumber,
  fieldAsBuffer,
  fieldAsDouble,
  fieldAllBuffers,
  RawField,
} from './triplinkClient.js';

// ─── Config ───────────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 30_000;
const PER_PAGE = 100;

/**
 * Confirmed working methods (from gRPC reflection + runtime testing):
 *
 * PRIMARY — TripGet (services.v1.TripsService/TripGet)
 *   A list/search endpoint. Correct request schema (from reflection):
 *     field 1 (int64)           = page
 *     field 2 (int64)           = per_page
 *     field 3 (string repeated) = trip_ids  (UUIDs for specific lookup)
 *     field 4 (enum repeated)   = statuses  (1 = AVAILABLE = needs dispatch)
 *     field 9 (string)          = start_date YYYY-MM-DD
 *     field 10 (string)         = end_date   YYYY-MM-DD
 *   Response: field 1 (repeated) = trip messages with full address data.
 *
 * FALLBACK — VehicleTripStatusGet (services.v1.TripsService/VehicleTripStatusGet)
 *   Shows marketplace trip offers available to our fleet.
 *   Returns trip UUIDs + status codes but NO addresses.
 *   Trip UUIDs are in a different namespace than TripGet (pre-acceptance offers).
 */
const TRIPGET_METHOD          = 'services.v1.TripsService/TripGet';
const VEHICLE_STATUS_METHOD   = 'services.v1.TripsService/VehicleTripStatusGet';

// ─── State ────────────────────────────────────────────────────────────────────

export interface PollerStatus {
  running: boolean;
  activeMethod: string | null;
  lastPollAt: Date | null;
  lastPollError: string | null;
  pollCount: number;
  tripsImported: number;
  /** Marketplace offers seen via VehicleTripStatusGet when TripGet has no data yet. */
  marketplaceOfferCount: number;
}

let pollerState: PollerStatus = {
  running: false,
  activeMethod: null,
  lastPollAt: null,
  lastPollError: null,
  pollCount: 0,
  tripsImported: 0,
  marketplaceOfferCount: 0,
};

let pollTimer: ReturnType<typeof setInterval> | null = null;
let stopped = false;

export function getPollerStatus(): PollerStatus {
  return { ...pollerState };
}

// ─── Request builder ──────────────────────────────────────────────────────────

/** Build a date string in YYYY-MM-DD format. */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Build a TripGet request for today's trips (no status filter — all active trips).
 *
 * Schema confirmed via gRPC reflection (services.v1.TripsService/TripGet):
 *   field 1 (int64)         = page
 *   field 2 (int64)         = per_page
 *   field 9 (string)        = start_date  YYYY-MM-DD
 *   field 10 (string)       = end_date    YYYY-MM-DD
 *
 * We intentionally omit field 4 (statuses) to get ALL today's trips, then
 * filter by isImportable() when processing. This ensures the discovery probe
 * succeeds even when no AVAILABLE trips are present yet.
 *
 * TripStatus enum (from gRPC reflection):
 *   1 = AVAILABLE  (needs driver — import these)
 *   2 = PENDING    (scheduled, driver may not be assigned — also import)
 *   5 = ASSIGNED   6 = EN_ROUTE   7 = ARRIVED   8 = IN_PROGRESS
 *   9 = FINISHED   10+ = CANCELED variants
 */
function buildTripGetRequest(page = 1): string {
  const t = today();
  return encodeGrpcWebText(Buffer.concat([
    encodeVarintField(1, page),    // page
    encodeVarintField(2, PER_PAGE),// per_page
    encodeStringField(9, t),       // start_date
    encodeStringField(10, t),      // end_date
  ]));
}

/**
 * Build a VehicleTripStatusGet request (fallback).
 * Shows marketplace offers available to our fleet.  Returns trip UUIDs
 * and status codes but NO address data.
 */
function buildVehicleTripStatusRequest(): string {
  const t = today();
  const fleetId = process.env['TRIPLINK_FLEET_ID']?.trim() ?? '';
  return encodeGrpcWebText(Buffer.concat([
    encodeStringField(1, t),
    encodeStringField(2, t),
    encodeStringField(3, fleetId),
  ]));
}

// ─── gRPC unary call ──────────────────────────────────────────────────────────

async function grpcCall(method: string, requestBody: string): Promise<Buffer[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);

  let response: Response;
  try {
    response = await fetch(`${TRIPLINK_API_BASE}/${method}`, {
      method: 'POST',
      headers: tripLinkHeaders(),
      body: requestBody,
      signal: ac.signal,
      // @ts-ignore — duplex is a Node.js fetch extension not yet in all TS lib defs
      duplex: 'half',
    });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  // gRPC errors come in response headers (grpc-status != 0), not HTTP status
  const grpcStatus = response.headers.get('grpc-status');
  if (grpcStatus !== null && grpcStatus !== '0') {
    const grpcMsg = response.headers.get('grpc-message') ?? 'unknown';
    throw new Error(`gRPC status ${grpcStatus}: ${grpcMsg}`);
  }

  // Streaming response: read all chunks until done (protected by readTimer).
  // TripGet with 100 trips returns ~130 KB of base64 — no byte cap here so
  // that extractFrames sees a complete frame rather than a truncated one.
  const reader = response.body?.getReader();
  const chunks: Buffer[] = [];
  if (reader) {
    try {
      const readTimer = setTimeout(() => reader.cancel(), 8_000);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      clearTimeout(readTimer);
    } catch { /* timeout — use whatever arrived */ }
    finally { reader.releaseLock(); }
  }

  const rawText = Buffer.concat(chunks).toString('utf8');
  const bytes = Buffer.from(rawText, 'base64');
  const { frames } = extractFrames(bytes);
  return frames.filter((f) => !f.isTrailer).map((f) => f.data);
}

// ─── Trip parsers ─────────────────────────────────────────────────────────────

interface ParsedTrip {
  brokerPayload?: Record<string, unknown>;
  externalTripId: string;
  status: string;
  passengerName: string | null;
  passengerPhone: string | null;
  pickupAddress: string | null;
  dropoffAddress: string | null;
  pickupLat: string | null;
  pickupLng: string | null;
  dropoffLat: string | null;
  dropoffLng: string | null;
  scheduledTime: string | null;
  /** Broker fare in cents (field 27 of TripGet trip, e.g. "22.26" → 2226) */
  fareCents: number | null;
}

/** UUID pattern — 8-4-4-4-12 hex digits */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(s: string): boolean {
  return UUID_RE.test(s.trim());
}

/**
 * Parse a TripGet location sub-message (stop.field 3).
 *
 * Confirmed field paths (gRPC reflection + runtime decoding):
 *   field 2  (string) = full_address  e.g. "781 LINWOOD ST, BROOKLYN, NY, 11208"
 *   field 4  (string) = street
 *   field 5  (string) = city
 *   field 7  (string) = state
 *   field 8  (string) = zip
 *   field 9  (f64 LE, wire-type-1) = latitude
 *   field 10 (f64 LE, wire-type-1) = longitude
 */
function parseTripGetLocation(bytes: Buffer): { address: string | null; lat: number | null; lng: number | null } {
  const f = decodeRawProto(bytes);
  return {
    address: fieldAsString(f, 2),
    lat:     fieldAsDouble(f, 9),
    lng:     fieldAsDouble(f, 10),
  };
}

/**
 * Parse a TripGet stop sub-message.
 *
 * Confirmed field paths:
 *   field 2 (varint) = stop_type  (1 = pickup, 2 = dropoff)
 *   field 3 (bytes)  = location sub-message  ← see parseTripGetLocation
 *   field 4 (string) = scheduled_time  "YYYY-MM-DD HH:MM:SS"
 */
function parseTripGetStop(bytes: Buffer) {
  const f = decodeRawProto(bytes);
  const locBuf = fieldAsBuffer(f, 3);
  const location = locBuf ? parseTripGetLocation(locBuf) : { address: null, lat: null, lng: null };
  return { location, scheduledTime: fieldAsString(f, 4) };
}

/**
 * Parse a single TripGet trip message.
 *
 * Confirmed field paths (from gRPC reflection + 10,089-byte real response):
 *   field 1  (string) = trip_id (UUID)
 *   field 2  (string) = friendly_id  e.g. "4541"
 *   field 10 (bytes)  = status sub-message  →  field 1 (varint) = TripStatus enum
 *   field 13 (bytes)  = pickup stop   (stop_type=1)
 *   field 14 (bytes)  = dropoff stop  (stop_type=2)
 *
 * TripStatus enum (from reflection):
 *   0 = UNSPECIFIED  1 = AVAILABLE ← import these
 *   2 = PENDING  5 = ASSIGNED  6 = EN_ROUTE  …  9 = FINISHED
 */
function parseTripGetTrip(protoBytes: Buffer): ParsedTrip | null {
  const f = decodeRawProto(protoBytes);

  const tripId = fieldAsString(f, 1);
  // Accept any non-empty trip ID — TripLink has returned both UUID-format and
  // numeric string IDs (e.g. "2660959503") depending on the day/trip type.
  // A UUID-only guard here silently drops all numeric-ID trips.
  if (!tripId?.trim()) return null;

  // Trip status from field 10 sub-message
  const statusBuf = fieldAsBuffer(f, 10);
  const statusCode = statusBuf ? fieldAsNumber(decodeRawProto(statusBuf), 1) : null;

  // Pickup stop (field 13), Dropoff stop (field 14)
  const stop13 = fieldAsBuffer(f, 13);
  const stop14 = fieldAsBuffer(f, 14);
  const pickup  = stop13 ? parseTripGetStop(stop13) : null;
  const dropoff = stop14 ? parseTripGetStop(stop14) : null;

  // field 27 = broker fare as decimal string, e.g. "22.26"
  const fareStr = fieldAsString(f, 27);
  const fareFloat = fareStr ? parseFloat(fareStr) : NaN;
  const fareCents = isFinite(fareFloat) && fareFloat > 0 ? Math.round(fareFloat * 100) : null;

  return {
    externalTripId: tripId.trim(),
    brokerPayload: captureTripProtobuf(protoBytes),
    status: statusCode !== null ? String(statusCode) : 'Marketplace',
    passengerName:  null, // Not in basic TripGet trip message
    passengerPhone: null,
    pickupAddress:  pickup?.location.address  ?? null,
    dropoffAddress: dropoff?.location.address ?? null,
    pickupLat:      pickup?.location.lat  !== null && pickup?.location.lat  !== undefined ? String(pickup.location.lat)   : null,
    pickupLng:      pickup?.location.lng  !== null && pickup?.location.lng  !== undefined ? String(pickup.location.lng)   : null,
    dropoffLat:     dropoff?.location.lat !== null && dropoff?.location.lat !== undefined ? String(dropoff.location.lat)  : null,
    dropoffLng:     dropoff?.location.lng !== null && dropoff?.location.lng !== undefined ? String(dropoff.location.lng)  : null,
    scheduledTime:  pickup?.scheduledTime ?? dropoff?.scheduledTime ?? null,
    fareCents,
  };
}

/**
 * Parse VehicleTripStatusGet sub-message (fallback path).
 * No address data — enricher will geocode via Nominatim if needed.
 *
 * Confirmed structure:
 *   field 1 (string) = trip UUID
 *   field 2 (bytes)  → field 2 (bytes) → field 2 (varint) = status, field 6 (string) = scheduled_time
 */
function parseTripSubMessage(protoBytes: Buffer): ParsedTrip | null {
  const fields = decodeRawProto(protoBytes);
  const tripId = fieldAsString(fields, 1);
  if (!tripId || !isUuid(tripId)) return null;

  let statusCode: number | null = null;
  let scheduledTime: string | null = null;
  const f2 = fieldAsBuffer(fields, 2);
  if (f2) {
    const inner = decodeRawProto(f2);
    const f2f2 = fieldAsBuffer(inner, 2);
    if (f2f2) {
      const deepest = decodeRawProto(f2f2);
      statusCode = fieldAsNumber(deepest, 2);
      scheduledTime = fieldAsString(deepest, 6);
    }
  }

  return {
    externalTripId: tripId,
    status: statusCode !== null ? String(statusCode) : 'Marketplace',
    passengerName: null,
    passengerPhone: null,
    pickupAddress: null,
    dropoffAddress: null,
    pickupLat: null,
    pickupLng: null,
    dropoffLat: null,
    dropoffLng: null,
    scheduledTime,
    fareCents: null, // VehicleTripStatusGet has no fare data
  };
}

// ─── Trip importer ────────────────────────────────────────────────────────────

/**
 * Which TripGet status codes should trigger an import?
 *
 *   1 = TRIP_STATUS_AVAILABLE → needs driver assignment → IMPORT
 *   2 = TRIP_STATUS_PENDING   → scheduled, may need driver → IMPORT
 *   3 = WILL_CALL  4 = DRAFT  → not yet confirmed → skip
 *   5 = ASSIGNED and above    → already handled or done → skip
 *
 * VehicleTripStatusGet fallback also uses code=1 for marketplace offers.
 * String "Marketplace" from old fallback path is also accepted.
 */
function isImportable(status: string): boolean {
  const s = status.toLowerCase().trim();
  if (s === 'marketplace' || s === 'available' || s === 'pending') return true;
  const n = Number(s);
  if (!isNaN(n)) return n === 1 || n === 2; // AVAILABLE or PENDING
  return false;
}

/**
 * Import a TripGet trip that has real addresses and coordinates.
 * Only called from the TripGet path — never from VehicleTripStatusGet.
 * Trips without addresses are NEVER imported; they cannot be dispatched.
 */
async function importTripFromTripGet(trip: ParsedTrip): Promise<void> {
  const existing = await db
    .select({ id: mtaTripsTable.id })
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.brokerTripId, trip.externalTripId))
    .limit(1);

  if (existing.length > 0) {
    if (trip.brokerPayload) await recordBrokerPayload(existing[0]!.id, 'triplink-tripget', trip.brokerPayload);
    return;
  }

  if (!isImportable(trip.status)) {
    logger.debug({ status: trip.status, id: trip.externalTripId }, 'TripLink: non-importable status, skipping');
    return;
  }

  // Guard: require non-empty pickup address AND finite, non-zero lat AND lng.
  // TripGet always supplies all three for accepted trips; if any is missing
  // the proto structure has changed and we must not insert an undispatchable row.
  function isValidCoord(v: string | null): boolean {
    const n = Number(v);
    return v !== null && isFinite(n) && n !== 0;
  }

  const hasRealData =
    isValidCoord(trip.pickupLat) &&
    isValidCoord(trip.pickupLng) &&
    trip.pickupAddress !== null &&
    trip.pickupAddress.trim().length > 0;

  if (!hasRealData) {
    logger.warn(
      { id: trip.externalTripId, hasLat: isValidCoord(trip.pickupLat), hasLng: isValidCoord(trip.pickupLng), hasAddress: !!(trip.pickupAddress?.trim()) },
      'TripLink TripGet: trip missing real address or coordinates — skipping import',
    );
    return;
  }

  // Do NOT substitute placeholders or zeros — all required fields are validated above.
  const defaultCopayCents = await getDefaultCopayCents('triplink');
  const [inserted] = await db
    .insert(mtaTripsTable)
    .values({
      brokerTripId: trip.externalTripId,
      broker: 'triplink',
      brokerData: trip.brokerPayload ? brokerSnapshot('triplink-tripget', trip.brokerPayload) : null,
      status: 'pending_match',
      pickupLat:      trip.pickupLat!,
      pickupLng:      trip.pickupLng!,
      pickupAddress:  trip.pickupAddress!,
      dropoffLat:     isValidCoord(trip.dropoffLat) ? trip.dropoffLat! : trip.pickupLat!,
      dropoffLng:     isValidCoord(trip.dropoffLng) ? trip.dropoffLng! : trip.pickupLng!,
      dropoffAddress: trip.dropoffAddress?.trim() || trip.pickupAddress!,
      passengerName:  trip.passengerName  ?? 'TripLink passenger',
      passengerPhone: trip.passengerPhone ?? '',
      scheduledTime:  trip.scheduledTime  ? new Date(trip.scheduledTime) : new Date(),
      insuranceType:  'MTA',
      fareCents:      trip.fareCents ?? null,
      copayCents:     defaultCopayCents,
      brokerCallbackUrl: null,
    })
    .returning({ id: mtaTripsTable.id });

  pollerState.tripsImported++;
  // Log trip/broker IDs only — pickup addresses are passenger location PII.
  logger.info(
    { id: inserted.id, brokerTripId: trip.externalTripId },
    'TripLink trip imported with real address',
  );

  // TripGet already supplied real lat/lng → run matching engine directly.
  startMatchingFlow(inserted.id).catch((err) =>
    logger.error({ err, tripId: inserted.id }, 'Matching engine error after TripGet import'),
  );
}

// ─── Poll cycle ───────────────────────────────────────────────────────────────

/**
 * Process a TripGet response: parse trip sub-messages and import new ones.
 * Returns number of trips found (including already-imported ones).
 */
async function processTripGetFrames(frames: Buffer[]): Promise<number> {
  let seen = 0;
  for (const frame of frames) {
    const outerFields = decodeRawProto(frame);
    const tripBufs = fieldAllBuffers(outerFields, 1);
    for (const tripBuf of tripBufs) {
      const trip = parseTripGetTrip(tripBuf);
      if (trip) { seen++; await importTripFromTripGet(trip); }
    }
  }
  return seen;
}

/**
 * Count marketplace offers reported by VehicleTripStatusGet.
 * Used only for status display — these offers are NOT imported because
 * VehicleTripStatusGet returns no address data and their UUIDs are in a
 * different namespace than TripGet. Importing them would create DB rows
 * that can never be geocoded or dispatched.
 */
function countVehicleOffers(frames: Buffer[]): number {
  let count = 0;
  for (const frame of frames) {
    const outerFields = decodeRawProto(frame);
    const subMessages = outerFields.get(1) ?? [];
    for (const f of subMessages) {
      if (!(f.value instanceof Buffer)) continue;
      const trip = parseTripSubMessage(f.value);
      if (trip && isImportable(trip.status)) count++;
    }
  }
  return count;
}

async function poll(): Promise<void> {
  try {
    pollerState.lastPollAt = new Date();
    pollerState.pollCount++;

    // ── Primary: TripGet ────────────────────────────────────────────────────
    // Try TripGet on EVERY cycle — even when the fallback was selected at
    // startup. This ensures we switch as soon as today's trips appear.
    let tripGetFrames: Buffer[] = [];
    let tripGetError: string | null = null;

    try {
      tripGetFrames = await grpcCall(TRIPGET_METHOD, buildTripGetRequest());
    } catch (err: unknown) {
      tripGetError = err instanceof Error ? err.message : String(err);
      logger.debug({ err: tripGetError }, 'TripLink TripGet poll error');
    }

    if (tripGetFrames.length > 0) {
      // TripGet has data — use it and mark as primary method.
      if (pollerState.activeMethod !== TRIPGET_METHOD) {
        logger.info({ method: TRIPGET_METHOD }, 'TripLink: switching to TripGet (address data now available)');
        pollerState.activeMethod = TRIPGET_METHOD;
      }
      pollerState.lastPollError = null;

      // Paginate: keep fetching pages until we get fewer trips than PER_PAGE.
      let page = 1;
      let totalSeen = 0;
      let frames = tripGetFrames;
      while (frames.length > 0) {
        const seen = await processTripGetFrames(frames);
        totalSeen += seen;
        // If this page returned fewer trips than the page size, we've reached the end.
        if (seen < PER_PAGE) break;
        page++;
        try {
          frames = await grpcCall(TRIPGET_METHOD, buildTripGetRequest(page));
        } catch (err: unknown) {
          logger.debug({ err: err instanceof Error ? err.message : String(err), page }, 'TripLink TripGet pagination error — stopping');
          break;
        }
      }

      logger.debug({ method: TRIPGET_METHOD, pages: page, tripsFound: totalSeen }, 'TripLink poll complete');
      return;
    }

    // ── Fallback: VehicleTripStatusGet ──────────────────────────────────────
    // TripGet returned empty (no trips scheduled today yet, or probe failed).
    // Use VehicleTripStatusGet only to OBSERVE marketplace offer count —
    // never to import, because it carries no address data.
    let vehicleFrames: Buffer[] = [];
    try {
      vehicleFrames = await grpcCall(VEHICLE_STATUS_METHOD, buildVehicleTripStatusRequest());
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      pollerState.lastPollError = msg;
      logger.warn({ err: msg }, 'TripLink VehicleTripStatusGet poll error');
      return;
    }

    if (pollerState.activeMethod !== VEHICLE_STATUS_METHOD) {
      logger.info({ method: VEHICLE_STATUS_METHOD }, 'TripLink: TripGet empty — monitoring via VehicleTripStatusGet (no import)');
      pollerState.activeMethod = VEHICLE_STATUS_METHOD;
    }

    const offerCount = countVehicleOffers(vehicleFrames);
    pollerState.marketplaceOfferCount = offerCount;
    pollerState.lastPollError = null;

    logger.debug(
      { method: VEHICLE_STATUS_METHOD, offerCount, note: 'offers not imported — no address data' },
      'TripLink poll complete (fallback)',
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    pollerState.lastPollError = msg;
    logger.warn({ err: msg }, 'TripLink poll error');
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function startTripLinkPoller(): Promise<void> {
  if (!process.env['TRIPLINK_BEARER_TOKEN']) {
    logger.warn('TRIPLINK_BEARER_TOKEN not set — TripLink poller will not start');
    return;
  }

  stopped = false;
  pollerState.running = true;

  // poll() selects the method dynamically on every cycle:
  //   - Tries TripGet first (returns real addresses)
  //   - Falls back to VehicleTripStatusGet for offer counting only (no import)
  //   - Switches back to TripGet as soon as data is available again
  // No static method lock at startup.
  logger.info({ interval: POLL_INTERVAL_MS }, 'TripLink poller starting');

  // Immediate first poll
  await poll();

  logger.info(
    { method: pollerState.activeMethod, interval: POLL_INTERVAL_MS },
    'TripLink poller started',
  );

  // Schedule recurring polls
  pollTimer = setInterval(() => {
    if (!stopped) poll();
  }, POLL_INTERVAL_MS);
}

export function stopTripLinkPoller(): void {
  stopped = true;
  if (pollTimer) clearInterval(pollTimer);
  pollerState.running = false;
}

export async function triggerPollNow(): Promise<void> {
  await poll();
}
