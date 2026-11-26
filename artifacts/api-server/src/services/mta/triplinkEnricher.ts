/**
 * TripLink Trip Enricher
 *
 * After a TripLink trip is imported, this module calls
 * services.v1.TripsService/TripGet (with the correct field mapping derived
 * from gRPC reflection) to fetch full trip details:
 *   - Pickup / dropoff addresses and coordinates
 *   - Passenger name and phone
 *
 * TripGet request schema (from reflection):
 *   field 1 (int64)          → page
 *   field 2 (int64)          → per_page
 *   field 3 (string repeated)→ trip_ids   ← correct field for UUID lookup
 *   field 9 (string)         → start_date
 *   field 10 (string)        → end_date
 *
 * TripGet response field paths (confirmed via runtime decoding):
 *   field 1 (repeated bytes) → trip messages
 *     trip.f1 (string)       → trip_id (UUID)
 *     trip.f13 (bytes)       → pickup stop
 *     trip.f14 (bytes)       → dropoff stop
 *     stop.f3 (bytes)        → location
 *       location.f2 (string) → full_address
 *       location.f4 (string) → street
 *       location.f5 (string) → city
 *       location.f9 (f64 LE) → latitude
 *       location.f10 (f64 LE)→ longitude
 *
 * If TripGet finds no data (trip not yet accepted, or still pending),
 * we geocode the pickup address via Nominatim as a fallback.
 *
 * All errors are non-fatal — if enrichment fails the trip stays with
 * placeholder data and will be visible in Marketplace for manual dispatch.
 */

import { db, mtaTripsTable } from '@workspace/db';
import { captureTripProtobuf } from './brokerPayload.js';
import { recordBrokerPayload } from './brokerPayloadStore.js';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger.js';
import { startMatchingFlow } from './matchingEngine.js';
import {
  TRIPLINK_API_BASE,
  tripLinkHeaders,
  encodeGrpcWebText,
  encodeStringField,
  encodeVarintField,
  extractFrames,
  decodeRawProto,
  fieldAsString,
  fieldAsBuffer,
  fieldAsDouble,
  fieldAllBuffers,
} from './triplinkClient.js';

const TRIPGET_METHOD = 'services.v1.TripsService/TripGet';
const TIMEOUT_MS = 12_000;

// ─── gRPC call ────────────────────────────────────────────────────────────────

async function callTripGet(tripUuid: string): Promise<Buffer[]> {
  // Correct TripGet request (from gRPC reflection):
  //   field 1 (int64)  = page
  //   field 2 (int64)  = per_page
  //   field 3 (string) = trip_ids (repeated) ← UUID goes here, not field 1
  const requestBody = encodeGrpcWebText(Buffer.concat([
    encodeVarintField(1, 1),           // page = 1
    encodeVarintField(2, 1),           // per_page = 1
    encodeStringField(3, tripUuid),    // trip_ids[0] = our UUID
  ]));

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${TRIPLINK_API_BASE}/${TRIPGET_METHOD}`, {
      method: 'POST',
      headers: tripLinkHeaders(),
      body: requestBody,
      signal: ac.signal,
      // @ts-ignore — duplex is a Node.js fetch extension not yet in all TS lib defs
      duplex: 'half',
    });
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
  clearTimeout(timer);

  if (!response.ok) {
    logger.debug({ status: response.status }, 'TripLink TripGet: HTTP error');
    return [];
  }

  const grpcStatus = response.headers.get('grpc-status');
  if (grpcStatus !== null && grpcStatus !== '0') {
    const msg = response.headers.get('grpc-message') ?? 'unknown';
    logger.debug({ grpcStatus, msg }, 'TripLink TripGet: gRPC error');
    return [];
  }

  const reader = response.body?.getReader();
  const chunks: Buffer[] = [];
  if (reader) {
    try {
      const rt = setTimeout(() => reader.cancel(), 8_000);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      clearTimeout(rt);
    } catch { /* timeout — use whatever arrived */ }
    finally { reader.releaseLock(); }
  }

  const rawText = Buffer.concat(chunks).toString('utf8');
  const bytes = Buffer.from(rawText, 'base64');
  const { frames } = extractFrames(bytes);
  return frames.filter((f) => !f.isTrailer).map((f) => f.data);
}

// ─── TripGet response parser ──────────────────────────────────────────────────

interface ParsedLocation {
  address: string | null;
  lat: number | null;
  lng: number | null;
}

/**
 * Parse a TripGet location sub-message (stop.field 3).
 * Confirmed field paths (gRPC reflection + runtime decoding):
 *   f2  = full_address (string)
 *   f4  = street (string)
 *   f5  = city (string)
 *   f9  = latitude (float64 little-endian, wire type 1)
 *   f10 = longitude (float64 little-endian, wire type 1)
 */
function parseLocation(bytes: Buffer): ParsedLocation {
  const f = decodeRawProto(bytes);
  const address = fieldAsString(f, 2);
  const lat = fieldAsDouble(f, 9);
  const lng = fieldAsDouble(f, 10);
  return { address, lat, lng };
}

interface ParsedStop {
  location: ParsedLocation;
  scheduledTime: string | null;
}

/**
 * Parse a TripGet stop sub-message (trip.field 13 = pickup, trip.field 14 = dropoff).
 * Confirmed field paths:
 *   f2 = stop_type varint (1=pickup, 2=dropoff)
 *   f3 = location sub-message
 *   f4 = scheduled_time string ("YYYY-MM-DD HH:MM:SS")
 */
function parseStop(bytes: Buffer): ParsedStop {
  const f = decodeRawProto(bytes);
  const locBuf = fieldAsBuffer(f, 3);
  const location = locBuf ? parseLocation(locBuf) : { address: null, lat: null, lng: null };
  const scheduledTime = fieldAsString(f, 4);
  return { location, scheduledTime };
}

interface TripGetResult {
  brokerPayload: Record<string, unknown>;
  tripId: string;
  pickup: ParsedStop | null;
  dropoff: ParsedStop | null;
}

/**
 * Find a specific trip by UUID in TripGet response frames.
 * TripGetResponse: field 1 (repeated) = trip messages.
 */
function findTripInResponse(frames: Buffer[], targetUuid: string): TripGetResult | null {
  for (const frame of frames) {
    const outer = decodeRawProto(frame);
    const tripBufs = fieldAllBuffers(outer, 1);

    for (const tripBuf of tripBufs) {
      const f = decodeRawProto(tripBuf);
      const tripId = fieldAsString(f, 1);
      if (!tripId || tripId.trim() !== targetUuid) continue;

      const stop13Buf = fieldAsBuffer(f, 13);
      const stop14Buf = fieldAsBuffer(f, 14);

      return {
        tripId: tripId.trim(),
        brokerPayload: captureTripProtobuf(tripBuf),
        pickup:  stop13Buf ? parseStop(stop13Buf) : null,
        dropoff: stop14Buf ? parseStop(stop14Buf) : null,
      };
    }
  }
  return null;
}

// ─── Nominatim geocoder (free, no API key) ────────────────────────────────────

interface GeocoderResult { lat: string; lng: string }

async function geocodeAddress(address: string): Promise<GeocoderResult | null> {
  try {
    const q = encodeURIComponent(address);
    const url = `https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=1&countrycodes=us`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'AT-Dispatch/1.0 (accessible-transit)' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = await res.json() as Array<{ lat: string; lon: string }>;
    if (!data.length) return null;
    return { lat: data[0].lat, lng: data[0].lon };
  } catch {
    return null;
  }
}

// ─── Typed DB update ──────────────────────────────────────────────────────────

interface TripEnrichmentUpdate {
  pickupAddress?:  string;
  dropoffAddress?: string;
  passengerName?:  string;
  passengerPhone?: string;
  pickupLat?:      string;
  pickupLng?:      string;
  dropoffLat?:     string;
  dropoffLng?:     string;
}

// ─── Main enricher ────────────────────────────────────────────────────────────

// ─── Exported TripGet lookup (for stream pre-import check) ───────────────────

export interface TripGetDetails {
  brokerPayload: Record<string, unknown>;
  pickupAddress:  string | null;
  dropoffAddress: string | null;
  pickupLat:  string | null;
  pickupLng:  string | null;
  dropoffLat: string | null;
  dropoffLng: string | null;
  scheduledTime: string | null;
}

/**
 * Look up a specific trip by UUID in TripGet and return its address/coordinate
 * data.  Returns null if the trip is not in TripGet scope (e.g. a pre-acceptance
 * marketplace offer whose UUID lives in a different namespace than our fleet's
 * accepted trips).
 *
 * Used by the FleetNotificationStream to gate import: a trip is only persisted
 * once TripGet confirms real coordinates, so no row is ever inserted at (0,0).
 */
export async function fetchTripGetDetails(brokerTripId: string): Promise<TripGetDetails | null> {
  let frames: Buffer[];
  try {
    frames = await callTripGet(brokerTripId);
  } catch {
    return null;
  }
  if (!frames.length) return null;

  const found = findTripInResponse(frames, brokerTripId);
  if (!found) return null;

  const pickupAddr = found.pickup?.location.address?.trim() ?? null;
  const pickupLat  = found.pickup?.location.lat;
  const pickupLng  = found.pickup?.location.lng;
  const dropoffLat = found.dropoff?.location.lat;
  const dropoffLng = found.dropoff?.location.lng;

  // All three are required before we allow an import:
  //   - non-empty pickup address string
  //   - finite, non-zero pickup latitude
  //   - finite, non-zero pickup longitude
  // Reject any response where TripGet didn't supply complete location data.
  function isValidCoord(v: number | null | undefined): v is number {
    return v !== null && v !== undefined && isFinite(v) && v !== 0;
  }

  if (!pickupAddr || !isValidCoord(pickupLat) || !isValidCoord(pickupLng)) return null;

  return {
    brokerPayload: found.brokerPayload,
    pickupAddress:  pickupAddr,
    dropoffAddress: found.dropoff?.location.address?.trim() ?? null,
    pickupLat:  String(pickupLat),
    pickupLng:  String(pickupLng),
    dropoffLat: isValidCoord(dropoffLat) ? String(dropoffLat) : null,
    dropoffLng: isValidCoord(dropoffLng) ? String(dropoffLng) : null,
    scheduledTime: found.pickup?.scheduledTime ?? found.dropoff?.scheduledTime ?? null,
  };
}

// ─── Main enricher ────────────────────────────────────────────────────────────

export async function enrichTripDetails(brokerTripId: string, dbTripId: number): Promise<void> {
  // Deduplicated matching trigger — exactly once regardless of success/failure path.
  let matchingTriggered = false;
  const triggerMatching = () => {
    if (matchingTriggered) return;
    matchingTriggered = true;
    startMatchingFlow(dbTripId).catch((err) =>
      logger.error({ err, tripId: dbTripId }, 'Matching engine error after enrichment'),
    );
  };

  try {
    // ── TripGet lookup ────────────────────────────────────────────────────────
    // Uses the correct field mapping from gRPC reflection:
    //   field 3 (trip_ids) = repeated string — the UUID goes here, NOT field 1.
    // Returns data for trips already accepted by our fleet. Pre-acceptance
    // marketplace trips return empty (TripGet only sees our scope).
    const frames = await callTripGet(brokerTripId);
    const found = frames.length > 0 ? findTripInResponse(frames, brokerTripId) : null;
    if (found) await recordBrokerPayload(dbTripId, 'triplink-tripget', found.brokerPayload);

    if (found) {
      logger.info(
        {
          brokerTripId,
          hasPickup:  !!found.pickup?.location.address,
          hasDropoff: !!found.dropoff?.location.address,
          hasPickupCoords: found.pickup?.location.lat !== null,
        },
        'TripLink TripGet: trip found in response',
      );
    } else {
      logger.debug(
        { brokerTripId, frames: frames.length },
        'TripLink TripGet: trip not in response — may be a pre-acceptance marketplace offer; trying Nominatim',
      );
    }

    let pickupAddress:  string | undefined = found?.pickup?.location.address  ?? undefined;
    let dropoffAddress: string | undefined = found?.dropoff?.location.address ?? undefined;
    let pickupLat:      string | undefined;
    let pickupLng:      string | undefined;
    let dropoffLat:     string | undefined;
    let dropoffLng:     string | undefined;

    // Use exact coordinates from TripGet — both lat and lng must independently
    // be finite and non-zero.  Never default a missing component to 0.
    function isValidCoord(v: number | null | undefined): v is number {
      return v !== null && v !== undefined && isFinite(v) && v !== 0;
    }
    const pLat = found?.pickup?.location.lat;
    const pLng = found?.pickup?.location.lng;
    if (isValidCoord(pLat) && isValidCoord(pLng)) {
      pickupLat = String(pLat);
      pickupLng = String(pLng);
    }
    const dLat = found?.dropoff?.location.lat;
    const dLng = found?.dropoff?.location.lng;
    if (isValidCoord(dLat) && isValidCoord(dLng)) {
      dropoffLat = String(dLat);
      dropoffLng = String(dLng);
    }

    // ── Nominatim fallback ────────────────────────────────────────────────────
    // Geocode if we have an address but no coordinates.
    if (pickupAddress && !(pickupLat && parseFloat(pickupLat) !== 0)) {
      const geo = await geocodeAddress(pickupAddress);
      if (geo) {
        pickupLat = geo.lat;
        pickupLng = geo.lng;
        logger.info(
          { brokerTripId, lat: geo.lat, lng: geo.lng },
          'TripLink: pickup geocoded via Nominatim',
        );
      }
    }

    if (dropoffAddress && !(dropoffLat && parseFloat(dropoffLat) !== 0)) {
      const geo = await geocodeAddress(dropoffAddress);
      if (geo) { dropoffLat = geo.lat; dropoffLng = geo.lng; }
    }

    // ── DB update ─────────────────────────────────────────────────────────────
    const updates: TripEnrichmentUpdate = {};
    if (pickupAddress  !== undefined) updates.pickupAddress  = pickupAddress;
    if (dropoffAddress !== undefined) updates.dropoffAddress = dropoffAddress;
    if (pickupLat      !== undefined) updates.pickupLat      = pickupLat;
    if (pickupLng      !== undefined) updates.pickupLng      = pickupLng;
    if (dropoffLat     !== undefined) updates.dropoffLat     = dropoffLat;
    if (dropoffLng     !== undefined) updates.dropoffLng     = dropoffLng;

    if (Object.keys(updates).length > 0) {
      await db
        .update(mtaTripsTable)
        .set(updates)
        .where(eq(mtaTripsTable.id, dbTripId));

      logger.info(
        { dbTripId, brokerTripId, fields: Object.keys(updates) },
        'TripLink trip enriched',
      );
    }

    // Gate matching on both pickup lat AND lng being validated and written.
    // - Pre-acceptance marketplace offers: TripGet returns empty → pickupLat/Lng undefined
    //   → no coords written → matching deferred until re-enrichment post-acceptance.
    // - Partial TripGet response (lat valid but lng missing/zero): also deferred;
    //   never match on a half-validated coordinate pair.
    function isRealCoordStr(v: string | undefined): boolean {
      if (v === undefined) return false;
      const n = Number(v);
      return isFinite(n) && n !== 0;
    }

    if (isRealCoordStr(pickupLat) && isRealCoordStr(pickupLng)) {
      triggerMatching();
    } else {
      logger.info(
        { brokerTripId, dbTripId, hasLat: !!pickupLat, hasLng: !!pickupLng },
        'TripLink: real pickup lat+lng not available after enrichment — matching deferred',
      );
    }
  } catch (err: unknown) {
    // Non-fatal — trip stays with placeholder data; matching NOT triggered.
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn({ err: msg, brokerTripId }, 'TripLink TripGet enrichment failed (non-fatal)');
  }
}
