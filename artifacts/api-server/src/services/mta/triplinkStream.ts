/**
 * TripLink FleetNotificationStream manager — HTTP/2 edition.
 *
 * TripLink's FleetNotificationStream is a gRPC server-streaming RPC.
 * Real gRPC streaming requires HTTP/2, which Node's built-in `fetch` does not
 * support.  We use `node:http2` instead, which gives us a proper HTTP/2
 * session with multiplexing.
 *
 * The stream sends notification frames whenever something changes for the fleet
 * (new marketplace trips, status updates, etc.).  On each data frame we try to
 * extract trip info and, if it's a new Marketplace trip, insert it into the DB
 * and run the matching engine.
 */

import http2 from 'node:http2';
import { db, mtaTripsTable } from '@workspace/db';
import { brokerSnapshot, captureTripProtobuf } from './brokerPayload.js';
import { recordBrokerPayload } from './brokerPayloadStore.js';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger.js';
import { startMatchingFlow } from './matchingEngine.js';
import { fetchTripGetDetails, enrichTripDetails } from './triplinkEnricher.js';
import { getDefaultCopayCents } from './paymentBreakdown.js';
import {
  encodeGrpcWebText,
  encodeVarintField,
  encodeStringField,
  extractFrames,
  decodeRawProto,
  fieldAsString,
  fieldAsNumber,
} from './triplinkClient.js';

const TRIPLINK_API_HOST = 'https://api-dashboard.triplink.ai';
const STREAM_METHOD   = '/services.v1.FleetService/FleetNotificationStream';

// ─── Public status ────────────────────────────────────────────────────────────

export interface StreamStatus {
  connected: boolean;
  connectAttempts: number;
  lastConnectedAt: Date | null;
  lastEventAt: Date | null;
  lastError: string | null;
  tripsReceived: number;
}

let status: StreamStatus = {
  connected: false,
  connectAttempts: 0,
  lastConnectedAt: null,
  lastEventAt: null,
  lastError: null,
  tripsReceived: 0,
};

let h2session: http2.ClientHttp2Session | null = null;
let h2stream:  http2.ClientHttp2Stream  | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let stopped = false;
// Guard: prevents multiple simultaneous event handlers from each scheduling a reconnect
let reconnectScheduled = false;

export function getStreamStatus(): StreamStatus { return { ...status }; }

// ─── Request builder ──────────────────────────────────────────────────────────

function buildStreamRequestBody(): Buffer {
  // TRIPLINK_FLEET_ID is a UUID string — encode as string field (wire type 2),
  // not as a varint.  parseInt() on a UUID gives NaN → 8 which is wrong.
  const fleetId = process.env['TRIPLINK_FLEET_ID']?.trim() ?? '';
  const proto   = encodeStringField(1, fleetId);

  // gRPC frame: 5-byte header [flags=0, length BE] + proto body
  const header = Buffer.alloc(5);
  header.writeUInt8(0, 0);
  header.writeUInt32BE(proto.length, 1);
  return Buffer.concat([header, proto]);
}

// ─── Notification parser ──────────────────────────────────────────────────────

interface ParsedTrip {
  brokerPayload: Record<string, unknown>;
  externalTripId: string;
  status: string;
  passengerName:  string | null;
  passengerPhone: string | null;
  pickupAddress:  string | null;
  dropoffAddress: string | null;
  pickupLat:  string | null;
  pickupLng:  string | null;
  dropoffLat: string | null;
  dropoffLng: string | null;
  scheduledTime: string | null;
}

function parseNotification(protoBytes: Buffer): ParsedTrip | null {
  const fields = decodeRawProto(protoBytes);

  // Log raw fields for schema discovery
  const raw: Record<number, string> = {};
  for (const [n, arr] of fields.entries()) {
    for (const f of arr) {
      raw[n] = f.value instanceof Buffer
        ? (/^[\x20-\x7e\s]*$/.test(f.value.toString('utf8'))
            ? f.value.toString('utf8')
            : f.value.toString('hex').slice(0, 80))
        : String(f.value);
    }
  }
  logger.debug({ fieldNumbers: Object.keys(raw) }, 'TripLink notification fields received');

  const tripId =
    fieldAsString(fields, 2) ??
    fieldAsString(fields, 3) ??
    fieldAsString(fields, 1);

  if (!tripId || tripId.length < 4) return null;

  return {
    externalTripId: tripId,
    brokerPayload: captureTripProtobuf(protoBytes),
    status: fieldAsString(fields, 4) ?? fieldAsNumber(fields, 4)?.toString() ?? 'Marketplace',
    passengerName:  fieldAsString(fields, 5),
    passengerPhone: fieldAsString(fields, 6),
    pickupAddress:  fieldAsString(fields, 7),
    dropoffAddress: fieldAsString(fields, 8),
    pickupLat:  fieldAsString(fields, 9),
    pickupLng:  fieldAsString(fields, 10),
    dropoffLat: fieldAsString(fields, 11),
    dropoffLng: fieldAsString(fields, 12),
    scheduledTime: fieldAsString(fields, 13),
  };
}

// ─── Trip importer ────────────────────────────────────────────────────────────

async function handleParsedTrip(trip: ParsedTrip): Promise<void> {
  const existing = await db
    .select({ id: mtaTripsTable.id })
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.brokerTripId, trip.externalTripId))
    .limit(1);

  if (existing.length > 0) {
    await recordBrokerPayload(existing[0]!.id, 'triplink-stream', trip.brokerPayload);
    return;
  }

  const s = trip.status.toLowerCase();
  const isMarketplace =
    s.includes('marketplace') || s.includes('available') ||
    s === 'd' || s === '0';

  if (!isMarketplace) {
    logger.debug({ status: trip.status }, 'TripLink: non-marketplace, skipping');
    return;
  }

  // Opportunistically try TripGet for this UUID.
  // - For post-acceptance trips (already in our fleet scope): returns real coords → import + match immediately.
  // - For pre-acceptance marketplace offers (different UUID namespace): returns null → import with
  //   placeholder coords and defer matching until re-enrichment after acceptance.
  //   The trip is still persisted so dispatchers can see and act on it in Marketplace.
  const details = await fetchTripGetDetails(trip.externalTripId);
  const defaultCopayCents = await getDefaultCopayCents('triplink');

  const [inserted] = await db
    .insert(mtaTripsTable)
    .values({
      brokerTripId:  trip.externalTripId,
      broker:        'triplink',
      brokerData: {
        ...brokerSnapshot('triplink-stream', trip.brokerPayload),
        ...(details?.brokerPayload ? brokerSnapshot('triplink-tripget', details.brokerPayload) : {}),
      },
      status:        'pending_match',
      pickupLat:     details?.pickupLat     ?? '0',
      pickupLng:     details?.pickupLng     ?? '0',
      pickupAddress: details?.pickupAddress ?? 'TripLink pickup',
      dropoffLat:    details?.dropoffLat    ?? '0',
      dropoffLng:    details?.dropoffLng    ?? '0',
      dropoffAddress: details?.dropoffAddress ?? 'TripLink dropoff',
      passengerName:  trip.passengerName  ?? 'TripLink passenger',
      passengerPhone: trip.passengerPhone ?? '',
      scheduledTime:  details?.scheduledTime
        ? new Date(details.scheduledTime)
        : trip.scheduledTime ? new Date(trip.scheduledTime) : new Date(),
      insuranceType: 'MTA',
      copayCents: defaultCopayCents,
      brokerCallbackUrl: null,
    })
    .returning({ id: mtaTripsTable.id });

  status.tripsReceived++;

  if (details?.pickupLat) {
    // Real coordinates from TripGet — run matching immediately.
    // Log IDs only; pickup address is passenger location PII.
    logger.info(
      { id: inserted.id, brokerTripId: trip.externalTripId },
      'TripLink trip imported via stream with real address — starting matching',
    );
    startMatchingFlow(inserted.id).catch((err) =>
      logger.error({ err, tripId: inserted.id }, 'Matching engine error after stream import'),
    );
  } else {
    // Pre-acceptance marketplace offer: imported with placeholder coords.
    // Visible to dispatchers in Marketplace. Matching deferred until re-enrichment
    // after acceptance via POST /api/mta/triplink/enrich/:id triggers another
    // enrichTripDetails() call, which will then find real TripGet data.
    logger.info(
      { id: inserted.id, brokerTripId: trip.externalTripId },
      'TripLink marketplace offer imported — matching deferred until post-acceptance re-enrichment',
    );
    // Schedule an enrichment attempt — the enricher will gate matching on real coords.
    enrichTripDetails(trip.externalTripId, inserted.id).catch((err) =>
      logger.error({ err, tripId: inserted.id }, 'TripLink enrichment error after stream import'),
    );
  }
}

// ─── Frame accumulator ────────────────────────────────────────────────────────

// Native gRPC over HTTP/2 sends raw binary frames (no base64).
// Chunks may not align with frame boundaries so we accumulate bytes.
let binaryAccumulator: Buffer<ArrayBufferLike> = Buffer.alloc(0);

function processChunk(chunk: Buffer): void {
  binaryAccumulator = Buffer.concat([binaryAccumulator, chunk]);
  const { frames, remaining } = extractFrames(binaryAccumulator);
  binaryAccumulator = remaining;

  for (const frame of frames) {
    if (frame.isTrailer) {
      logger.debug({ trailer: frame.data.toString('utf8') }, 'TripLink trailer');
      continue;
    }
    status.lastEventAt = new Date();
    const parsed = parseNotification(frame.data);
    if (parsed) {
      handleParsedTrip(parsed).catch((err) =>
        logger.error({ err }, 'Error handling TripLink notification'),
      );
    }
  }
}

// ─── HTTP/2 connection ────────────────────────────────────────────────────────

const INITIAL_BACKOFF_MS = 3_000;
const MAX_BACKOFF_MS     = 60_000;
let backoffMs = INITIAL_BACKOFF_MS;

function connect(): void {
  if (stopped) return;

  status.connectAttempts++;
  status.connected     = false;
  status.lastError     = null;
  binaryAccumulator    = Buffer.alloc(0);

  logger.info({ attempt: status.connectAttempts }, 'TripLink: opening FleetNotificationStream (HTTP/2)');

  const token   = process.env['TRIPLINK_BEARER_TOKEN']?.trim() ?? '';
  const fleetId = process.env['TRIPLINK_FLEET_ID']?.trim() ?? '8';

  try {
    h2session = http2.connect(TRIPLINK_API_HOST, {
      // TLS — use system root CAs
    });

    h2session.on('error', (err) => {
      if (stopped) return;
      status.lastError = err.message;
      logger.warn({ err: err.message }, 'TripLink: HTTP/2 session error');
      cleanup();
      scheduleReconnect();
    });

    h2session.on('close', () => {
      if (stopped) return;
      logger.info('TripLink: HTTP/2 session closed');
      status.connected = false;
      scheduleReconnect();
    });

    const requestBody = buildStreamRequestBody();

    h2stream = h2session.request({
      ':method':        'POST',
      ':path':           STREAM_METHOD,
      ':scheme':        'https',
      ':authority':     'api-dashboard.triplink.ai',
      // Native gRPC over HTTP/2 — binary protobuf, no base64
      'content-type':   'application/grpc+proto',
      'te':             'trailers',        // required for gRPC HTTP/2
      'authorization':  `Bearer ${token}`,
      'fleet_id':        fleetId,
      'company_id':      fleetId,          // required by some TripLink services
      'cache-control':  'no-store',
    });

    h2stream.write(requestBody);
    h2stream.end();

    h2stream.on('response', (headers) => {
      const grpcStatus = headers['grpc-status'];
      const grpcMsg    = headers['grpc-message'];

      if (grpcStatus !== undefined && grpcStatus !== '0') {
        status.lastError = `gRPC ${grpcStatus}: ${grpcMsg ?? ''}`;
        logger.warn({ grpcStatus, grpcMsg }, 'TripLink: stream rejected by server');
        cleanup();
        scheduleReconnect();
        return;
      }

      status.connected      = true;
      status.lastConnectedAt = new Date();
      backoffMs             = INITIAL_BACKOFF_MS; // reset on success
      logger.info('TripLink: FleetNotificationStream connected via HTTP/2');
    });

    h2stream.on('data', (chunk: Buffer) => {
      try { processChunk(chunk); }
      catch (err) { logger.warn({ err }, 'TripLink: frame parse error'); }
    });

    h2stream.on('end', () => {
      if (stopped) return;
      status.connected = false;
      logger.info('TripLink: stream ended, reconnecting');
      cleanup();
      scheduleReconnect();
    });

    h2stream.on('error', (err) => {
      if (stopped) return;
      status.lastError = err.message;
      status.connected = false;
      logger.warn({ err: err.message }, 'TripLink: stream error');
      cleanup();
      scheduleReconnect();
    });

  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    status.lastError = msg;
    logger.warn({ err: msg }, 'TripLink: connect() threw');
    scheduleReconnect();
  }
}

function cleanup(): void {
  try { h2stream?.close(); } catch { /* ignore */ }
  try { h2session?.close(); } catch { /* ignore */ }
  h2stream  = null;
  h2session = null;
}

function scheduleReconnect(): void {
  if (stopped) return;
  if (reconnectScheduled) return; // already queued — don't stack multiple timers
  reconnectScheduled = true;
  reconnectTimer = setTimeout(() => {
    reconnectScheduled = false;
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    connect();
  }, backoffMs);
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function startTripLinkStream(): void {
  if (!process.env['TRIPLINK_BEARER_TOKEN']) {
    logger.warn('TRIPLINK_BEARER_TOKEN not set — TripLink stream will not start');
    return;
  }
  stopped   = false;
  backoffMs = INITIAL_BACKOFF_MS;
  connect();
}

export function stopTripLinkStream(): void {
  stopped = true;
  reconnectScheduled = false;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  cleanup();
  status.connected = false;
}

export function reconnectTripLinkStream(): void {
  stopTripLinkStream();
  stopped   = false;
  backoffMs = INITIAL_BACKOFF_MS;
  setTimeout(connect, 500);
}
