/**
 * MyLe Pending Rides Poller
 *
 * Every MYLE_POLL_INTERVAL_MS we call GET /rides/pending_rides, deduplicate
 * against our DB, and import new rides into mta_trips for the matching engine.
 *
 * NOTE: The REST endpoint /rides/pending_rides requires full_access=1 on the
 * MyLe account. If the account lacks that permission, the poller will receive
 * 403 on every call. After MAX_CONSECUTIVE_403 consecutive 403s the poller
 * stops itself — Socket.IO is the primary real-time channel and the REST
 * poller is only a safety-net fallback.
 *
 * Re-auth flow:
 *  - On 401: polling pauses; status.needsReauth = true.
 *  - Dispatcher hits POST /mta/myle/auth/request → enters SMS code → POST /mta/myle/auth/verify.
 *  - Polling resumes automatically once a valid token is present.
 */

import { db, mtaTripsTable } from '@workspace/db';
import { eq } from 'drizzle-orm';
import { brokerSnapshot } from './brokerPayload.js';
import { recordBrokerPayload } from './brokerPayloadStore.js';
import { logger } from '../../lib/logger.js';
import { startMatchingFlow } from './matchingEngine.js';
import { getDefaultCopayCents } from './paymentBreakdown.js';
import {
  loadSavedToken,
  hasToken,
  getPendingRides,
  type MyleRide,
} from './myleClient.js';
import { MYLE_POLL_INTERVAL_MS } from './myleConfig.js';

// ─── Status ───────────────────────────────────────────────────────────────────

/** After this many consecutive 403 responses the poller stops itself. */
const MAX_CONSECUTIVE_403 = 3;

export interface MylePollerStatus {
  running: boolean;
  needsReauth: boolean;
  restDisabled: boolean;
  restDisabledReason: string | null;
  lastPollAt: Date | null;
  lastPollError: string | null;
  pollCount: number;
  tripsImported: number;
}

let state: MylePollerStatus = {
  running: false,
  needsReauth: false,
  restDisabled: false,
  restDisabledReason: null,
  lastPollAt: null,
  lastPollError: null,
  pollCount: 0,
  tripsImported: 0,
};

let pollTimer: ReturnType<typeof setInterval> | null = null;
let stopped = false;
/** Tracks consecutive 403 responses; reset to 0 on any non-403 result. */
let consecutive403 = 0;

export function getMylePollerStatus(): MylePollerStatus {
  return { ...state };
}

// ─── Ride mapper ──────────────────────────────────────────────────────────────

/**
 * Normalise a raw MyLe ride into the shape our DB expects.
 * Fields are guessed from common dispatch API conventions; we log the raw
 * structure on first poll so we can refine this over time.
 */
function normaliseRide(r: MyleRide): {
  brokerTripId: string;
  pickupAddress: string;
  pickupLat: string;
  pickupLng: string;
  dropoffAddress: string;
  dropoffLat: string;
  dropoffLng: string;
  passengerName: string;
  passengerPhone: string;
  scheduledTime: Date | null;
} | null {
  const id = String(r.id ?? '');
  if (!id) return null;

  // Pickup
  const pickupAddress =
    r.pickup_address ??
    r.pickup?.address ??
    (r.origin as { address?: string } | undefined)?.address ??
    'MyLe pickup';

  const pickupLat = String(
    r.pickup_lat ?? r.pickup?.lat ??
    (r.origin as { lat?: unknown } | undefined)?.lat ?? '0',
  );
  const pickupLng = String(
    r.pickup_lng ?? r.pickup?.lng ??
    (r.origin as { lng?: unknown } | undefined)?.lng ?? '0',
  );

  // Dropoff
  const dropoffAddress =
    r.dropoff_address ??
    r.dropoff?.address ??
    (r.destination as { address?: string } | undefined)?.address ??
    'MyLe dropoff';

  const dropoffLat = String(
    r.dropoff_lat ?? r.dropoff?.lat ??
    (r.destination as { lat?: unknown } | undefined)?.lat ?? '0',
  );
  const dropoffLng = String(
    r.dropoff_lng ?? r.dropoff?.lng ??
    (r.destination as { lng?: unknown } | undefined)?.lng ?? '0',
  );

  // Passenger
  const passengerName =
    r.passenger_name ??
    r.rider?.name ??
    (r.passenger as { name?: string } | undefined)?.name ??
    'MyLe passenger';

  const passengerPhone =
    r.passenger_phone ??
    r.rider?.phone ??
    r.rider?.phone_number ??
    (r.passenger as { phone?: string } | undefined)?.phone ??
    '';

  // Schedule
  const rawTime = r.scheduled_at ?? r.pickup_time ?? r.ride_time;
  const scheduledTime = rawTime ? new Date(rawTime) : null;

  return {
    brokerTripId: `myle-${id}`,
    pickupAddress,
    pickupLat,
    pickupLng,
    dropoffAddress,
    dropoffLat,
    dropoffLng,
    passengerName,
    passengerPhone,
    scheduledTime,
  };
}

// ─── Import logic ─────────────────────────────────────────────────────────────

async function importRide(ride: MyleRide): Promise<void> {
  const normalised = normaliseRide(ride);
  if (!normalised) {
    logger.debug({ rideId: ride.id }, 'MyLe: could not normalise ride, skipping');
    return;
  }

  // Dedup check
  const existing = await db
    .select({ id: mtaTripsTable.id })
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.brokerTripId, normalised.brokerTripId))
    .limit(1);

  if (existing.length > 0) {
    await recordBrokerPayload(existing[0]!.id, 'myle-rest', ride);
    return;
  }

  const defaultCopayCents = await getDefaultCopayCents('myle');
  const [inserted] = await db
    .insert(mtaTripsTable)
    .values({
      brokerTripId:   normalised.brokerTripId,
      broker:         'myle',
      brokerData: brokerSnapshot('myle-rest', ride),
      status:         'pending_match',
      pickupLat:      normalised.pickupLat,
      pickupLng:      normalised.pickupLng,
      pickupAddress:  normalised.pickupAddress,
      dropoffLat:     normalised.dropoffLat,
      dropoffLng:     normalised.dropoffLng,
      dropoffAddress: normalised.dropoffAddress,
      passengerName:  normalised.passengerName,
      passengerPhone: normalised.passengerPhone,
      scheduledTime:  normalised.scheduledTime ?? undefined,
      insuranceType:  'MTA',
      copayCents: defaultCopayCents,
      brokerCallbackUrl: null,
    })
    .returning({ id: mtaTripsTable.id });

  state.tripsImported++;
  logger.info(
    { id: inserted.id, brokerTripId: normalised.brokerTripId },
    'MyLe: trip imported',
  );

  startMatchingFlow(inserted.id).catch((err) =>
    logger.error({ err, tripId: inserted.id }, 'Matching engine error for MyLe trip'),
  );
}

// ─── Poll cycle ───────────────────────────────────────────────────────────────

function disableRestPoller(reason: string): void {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  state.running = false;
  state.restDisabled = true;
  state.restDisabledReason = reason;
  logger.warn(
    { reason },
    'MyLe REST poller disabled — Socket.IO is the active channel. ' +
    'REST can be retried manually via POST /mta/myle/sync.',
  );
}

interface PollOutcome {
  ok: boolean;
  /** HTTP status returned by MyLe, or 0 on network error. */
  status: number;
}

/**
 * Run one poll cycle.
 * Returns a typed outcome so callers can branch on the HTTP status without
 * inspecting error strings.
 * When called from the automatic interval the `fromInterval` flag suppresses
 * per-poll 403 logging (a single warning fires via disableRestPoller instead).
 */
async function poll(fromInterval = false): Promise<PollOutcome> {
  // Skip silently if REST has already been disabled due to permissions
  if (state.restDisabled) return { ok: false, status: 0 };

  if (!hasToken()) {
    state.needsReauth = true;
    state.lastPollError = 'No token — authenticate via /mta/myle/auth/request';
    return { ok: false, status: 0 };
  }

  try {
    const result = await getPendingRides();

    if (!result.ok) {
      state.lastPollError = result.error;

      if (result.status === 401) {
        consecutive403 = 0;
        state.needsReauth = true;
        logger.warn('MyLe: token expired — authenticate via admin panel');

      } else if (result.status === 403) {
        if (fromInterval) {
          // Automatic interval path: count and self-disable after threshold
          consecutive403++;
          if (consecutive403 >= MAX_CONSECUTIVE_403) {
            disableRestPoller(
              `${MAX_CONSECUTIVE_403} consecutive 403 responses — account lacks full_access. ` +
              'Socket.IO handles real-time trips.',
            );
          }
          // Suppress per-poll log noise; disableRestPoller logs the single warning
        } else {
          // Manual sync path: log once so the caller knows what happened
          logger.warn('MyLe: REST still returns 403 — account still lacks full_access');
        }

      } else {
        consecutive403 = 0;
        logger.warn({ error: result.error }, 'MyLe: poll error');
      }
      return { ok: false, status: result.status };
    }

    // Successful poll — reset backoff counter
    consecutive403 = 0;
    state.needsReauth = false;
    state.lastPollAt = new Date();
    state.lastPollError = null;
    state.pollCount++;

    const rides = result.rides;
    logger.debug({ count: rides.length }, 'MyLe: pending rides fetched');

    for (const ride of rides) {
      await importRide(ride);
    }
    return { ok: true, status: 200 };

  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    consecutive403 = 0;
    state.lastPollError = msg;
    logger.warn({ err: msg }, 'MyLe: unexpected poll error');
    return { ok: false, status: 0 };
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function startMylePoller(): Promise<void> {
  // Load any previously saved token from the database (survives restarts/deploys)
  await loadSavedToken();

  stopped = false;
  state.running = true;

  if (!hasToken()) {
    logger.warn('MyLe: no saved token found — polling will start once authenticated. Use POST /mta/myle/auth/request');
    state.needsReauth = true;
  } else {
    logger.info('MyLe: token loaded, starting poller');
  }

  // Immediate first poll (counts toward the 403 threshold)
  poll(true).catch((err) => logger.error({ err }, 'MyLe: initial poll error'));

  pollTimer = setInterval(() => {
    if (!stopped) poll(true).catch((err) => logger.error({ err }, 'MyLe: poll error'));
  }, MYLE_POLL_INTERVAL_MS);

  logger.info({ intervalMs: MYLE_POLL_INTERVAL_MS }, 'MyLe poller started');
}

export function stopMylePoller(): void {
  stopped = true;
  if (pollTimer) clearInterval(pollTimer);
  state.running = false;
}

/**
 * Force an immediate poll regardless of the restDisabled flag.
 * Useful when an admin wants to check if full_access has been granted.
 *
 * Behaviour:
 *  - If the poll succeeds: clears the disabled state and restarts the
 *    automatic interval so regular polling resumes.
 *  - If the poll fails (any reason): restores the previous disabled state
 *    exactly (no side effects on the interval).
 */
export async function triggerMylePollNow(): Promise<void> {
  // Snapshot state so we can restore it on failure
  const prevDisabled = state.restDisabled;
  const prevReason   = state.restDisabledReason;

  // Lift the guard so poll() runs
  state.restDisabled = false;
  consecutive403 = 0;

  const outcome = await poll(/* fromInterval */ false);

  if (outcome.ok) {
    // Success — REST is usable again; restart the automatic interval if needed
    state.restDisabled = false;
    state.restDisabledReason = null;
    if (!stopped && pollTimer === null) {
      pollTimer = setInterval(() => {
        if (!stopped) poll(true).catch((err) => logger.error({ err }, 'MyLe: poll error'));
      }, MYLE_POLL_INTERVAL_MS);
      state.running = true;
      logger.info('MyLe REST poller re-enabled after successful manual sync');
    }
  } else {
    // Failure — restore previous disabled state precisely
    state.restDisabled = prevDisabled;
    state.restDisabledReason = prevReason;
  }
}
