/**
 * TripLink Auto-Booking Service
 *
 * When our matching engine assigns a driver to a TripLink Marketplace trip,
 * this module automatically calls TripLink's API to accept/book the trip on
 * behalf of the fleet — no manual click in the portal required.
 *
 * Because we don't have .proto files, we probe candidate method names once
 * and cache the working one for subsequent calls.
 */

import {
  TRIPLINK_API_BASE,
  tripLinkHeaders,
  encodeGrpcWebText,
  encodeStringField,
  decodeRawProto,
  extractFrames,
} from './triplinkClient.js';
import { logger } from '../../lib/logger.js';

// ─── Known booking method (discovered via gRPC reflection) ────────────────────

/**
 * The booking method was confirmed via gRPC reflection:
 *   TripActionCtgService has exactly three methods:
 *     TripActionCtgVendorBook, TripActionCtgInsertMsgScreen, TripActionCtgRouteRequest
 *
 * TripActionCtgVendorBook is the CTG-specific vendor booking call used when
 * a broker accepts a Marketplace trip.
 */
const BOOKING_METHOD = 'services.v1.TripActionCtgService/TripActionCtgVendorBook';

let discoveredMethod: string | null = BOOKING_METHOD;
let probeComplete = true;

/** Returns the confirmed booking method without probing. */
export async function discoverBookingMethod(): Promise<string | null> {
  return BOOKING_METHOD;
}

// ─── Booking call ─────────────────────────────────────────────────────────────

export interface BookingResult {
  ok: boolean;
  method: string | null;
  grpcStatus: number | null;
  grpcMessage: string | null;
  /** Raw decoded proto fields from the response, if any */
  responseFields?: Record<number, string>;
  error?: string;
}

/**
 * gRPC-Web returns final status either as HTTP headers or as a trailer frame.
 * The TripLink gateway uses both forms, depending on the method and response.
 */
function grpcTrailerStatus(data: Buffer): { status: number | null; message: string | null } {
  const headers = new Map<string, string>();

  for (const line of data.toString('utf8').split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator === -1) continue;

    headers.set(
      line.slice(0, separator).trim().toLowerCase(),
      line.slice(separator + 1).trim(),
    );
  }

  const rawStatus = headers.get('grpc-status');
  return {
    status: rawStatus === undefined || !/^\d+$/.test(rawStatus) ? null : Number(rawStatus),
    message: headers.get('grpc-message') ?? null,
  };
}

/**
 * Book a TripLink trip on behalf of the fleet.
 *
 * @param externalTripId  The broker trip ID stored in our DB (brokerTripId)
 * @param driverExternalId  Our driver's externalDriverId (may be sent to TripLink)
 */
export async function bookTripOnTripLink(
  externalTripId: string,
  driverExternalId?: string,
): Promise<BookingResult> {
  const method = await discoverBookingMethod();

  if (!method) {
    return {
      ok: false,
      method: null,
      grpcStatus: null,
      grpcMessage: null,
      error: 'No booking method discovered. Provide the TripLink API docs or check Network tab.',
    };
  }

  // Build request protobuf for TripActionCtgVendorBook:
  //   field 1 — trip ID (UUID string)
  //   field 2 — driver ID (optional, string)
  //   field 3 — fleet/company UUID (string — NOT an integer)
  const fleetId = process.env['TRIPLINK_FLEET_ID'] ?? '';

  const proto = Buffer.concat([
    encodeStringField(1, externalTripId),
    ...(driverExternalId ? [encodeStringField(2, driverExternalId)] : []),
    encodeStringField(3, fleetId),
  ]);

  const body = encodeGrpcWebText(proto);

  try {
    const res = await fetch(`${TRIPLINK_API_BASE}/${method}`, {
      method: 'POST',
      headers: tripLinkHeaders(),
      body,
      signal: AbortSignal.timeout(15_000),
    });

    const grpcStatusStr = res.headers.get('grpc-status');
    let grpcStatus = grpcStatusStr !== null ? Number(grpcStatusStr) : null;
    let grpcMessage = res.headers.get('grpc-message') ?? null;

    const text = await res.text();
    const responseFields: Record<number, string> = {};

    if (text) {
      try {
        const bytes = Buffer.from(text, 'base64');
        const { frames } = extractFrames(bytes);
        for (const frame of frames) {
          if (frame.isTrailer) {
            const trailer = grpcTrailerStatus(frame.data);
            grpcStatus ??= trailer.status;
            grpcMessage ??= trailer.message;
            continue;
          }

          const fields = decodeRawProto(frame.data);
          for (const [num, arr] of fields.entries()) {
            const f = arr[0];
            responseFields[num] = f.value instanceof Buffer
              ? f.value.toString('utf8')
              : String(f.value);
          }
        }
      } catch {
        // parse failure — log raw
        responseFields[0] = text.slice(0, 200);
      }
    }

    const ok = grpcStatus === 0;

    logger.info(
      { externalTripId, driverExternalId, method, grpcStatus, grpcMessage, responseFields },
      ok ? 'TripLink: trip booked automatically ✓' : 'TripLink: auto-book call returned non-zero gRPC status',
    );

    return { ok, method, grpcStatus, grpcMessage, responseFields };
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error({ externalTripId, method, error }, 'TripLink: auto-book request failed');
    return { ok: false, method, grpcStatus: null, grpcMessage: null, error };
  }
}

// ─── Status ───────────────────────────────────────────────────────────────────

export function getBookingStatus() {
  return {
    probeComplete,
    discoveredMethod,
    method: BOOKING_METHOD,
  };
}

export function resetBookingProbe() {
  // No-op: method is now hardcoded, nothing to reset.
}
