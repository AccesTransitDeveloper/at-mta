/**
 * MyLe Socket.IO real-time listener.
 *
 * MyLe uses Socket.IO at wss://admin-ws.myle.tech with the JWT passed as
 * a query parameter: ?token=<jwt>
 *
 * We listen for `socket.rides.created` (and `socket.rides.assigned` as fallback)
 * to receive new rides in real-time — bypassing the REST /rides/pending_rides
 * endpoint which requires full_access=1.
 *
 * Token expiry handling:
 *   MyLe JWTs expire after 24 hours. When the socket connects we parse the
 *   token's `exp` claim and schedule a proactive disconnect 5 minutes before
 *   expiry, setting needsReauth=true so the admin panel can surface the alert.
 *   If the server sends an `unauthorized` event we immediately do the same.
 *
 * Re-auth flow:
 *   1. socket status.needsReauth becomes true (admin panel shows warning)
 *   2. Dispatcher opens admin panel → hits "Re-authenticate MyLe"
 *   3. POST /mta/myle/auth/request  → sends SMS
 *   4. POST /mta/myle/auth/verify   → saves new token, calls reconnectMyleSocket()
 *   5. Socket reconnects with fresh token; expiry timer is reset
 *
 * Timer safety:
 *   All deferred callbacks are tracked at module scope so reconnectMyleSocket()
 *   and stopMyleSocket() can reliably cancel every pending callback before
 *   starting a new connection cycle. connect() is also single-flight: if a live
 *   socket already exists it returns without creating a second one.
 */

import { io, Socket } from 'socket.io-client';
import { db, mtaTripsTable } from '@workspace/db';
import { brokerSnapshot } from './brokerPayload.js';
import { recordBrokerPayload } from './brokerPayloadStore.js';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger.js';
import { startMatchingFlow } from './matchingEngine.js';
import { hasToken, getToken, getTokenExpiry } from './myleClient.js';
import { getDefaultCopayCents } from './paymentBreakdown.js';

// ─── Config ───────────────────────────────────────────────────────────────────

const MYLE_SOCKET_URL = 'https://admin-ws.myle.tech';

/** Disconnect this many ms before the JWT expires (5 minutes). */
const EXPIRY_LEAD_MS = 5 * 60 * 1000;

// Events we care about
const RIDE_EVENTS = [
  'socket.rides.created',
  'socket.rides.assigned',   // fallback — fires when a ride enters dispatch
] as const;

// ─── Status ───────────────────────────────────────────────────────────────────

export interface MyleSocketStatus {
  running: boolean;
  connected: boolean;
  needsReauth: boolean;
  connectAttempts: number;
  lastConnectedAt: Date | null;
  lastEventAt: Date | null;
  lastError: string | null;
  tripsReceived: number;
  tokenExpiresAt: Date | null;
}

let socketStatus: MyleSocketStatus = {
  running: false,
  connected: false,
  needsReauth: false,
  connectAttempts: 0,
  lastConnectedAt: null,
  lastEventAt: null,
  lastError: null,
  tripsReceived: 0,
  tokenExpiresAt: null,
};

// ─── Module-scope timer handles ───────────────────────────────────────────────
// All deferred work is tracked here so reconnect/stop can cancel every callback.

let socket: Socket | null = null;
let stopped = false;

/** setTimeout: fires ~5 min before JWT exp to trigger re-auth. */
let expiryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * setInterval: polls for a token when the server starts without one.
 * Cleared as soon as a token appears (or the socket is stopped/reconnected).
 */
let authWaitTimer: ReturnType<typeof setInterval> | null = null;

/**
 * setTimeout: backs off 60s before retrying connect() when there is no token.
 * Cleared on reconnect/stop so it cannot fire after a manual re-auth.
 */
let noTokenRetryTimer: ReturnType<typeof setTimeout> | null = null;

export function getMyleSocketStatus(): MyleSocketStatus {
  return { ...socketStatus };
}

// ─── Timer helpers ────────────────────────────────────────────────────────────

function clearAllPendingTimers(): void {
  if (expiryTimer !== null) { clearTimeout(expiryTimer); expiryTimer = null; }
  if (authWaitTimer !== null) { clearInterval(authWaitTimer); authWaitTimer = null; }
  if (noTokenRetryTimer !== null) { clearTimeout(noTokenRetryTimer); noTokenRetryTimer = null; }
}

function scheduleExpiryWarning(): void {
  if (expiryTimer !== null) { clearTimeout(expiryTimer); expiryTimer = null; }

  const expiry = getTokenExpiry();
  if (!expiry) return;

  socketStatus.tokenExpiresAt = expiry;

  const msUntilExpiry = expiry.getTime() - Date.now();
  const msUntilWarn = msUntilExpiry - EXPIRY_LEAD_MS;

  if (msUntilWarn <= 0) {
    // Token already expired or expiring within 5 min — warn immediately
    handleTokenExpiry('Token already expired or expiring very soon');
    return;
  }

  logger.info(
    {
      expiresAt: expiry.toISOString(),
      warnInMs: msUntilWarn,
      warnInMin: Math.round(msUntilWarn / 60_000),
    },
    'MyLe socket: token expiry timer scheduled',
  );

  expiryTimer = setTimeout(() => {
    expiryTimer = null;
    handleTokenExpiry(`JWT expires at ${expiry.toISOString()}`);
  }, msUntilWarn);
}

function handleTokenExpiry(reason: string): void {
  logger.warn({ reason }, 'MyLe socket: JWT nearing expiry — re-authentication required');
  socketStatus.needsReauth = true;
  socketStatus.lastError = 'Token expiring — please re-authenticate via admin panel';
  // Disconnect cleanly. Do NOT reconnect automatically (no new token yet).
  socket?.disconnect();
  socket = null;
  socketStatus.connected = false;
}

// ─── Ride normaliser ──────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normaliseSocketRide(payload: any): {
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
  const r = payload?.ride ?? payload;
  const id = r?.id ?? r?.ride_id;
  if (!id) return null;

  return {
    brokerTripId: `myle-${id}`,
    pickupAddress:
      r.pickup_address ?? r.pickup?.address ?? r.start_address ?? 'MyLe pickup',
    pickupLat: String(r.pickup_lat ?? r.pickup?.lat ?? r.start_lat ?? '0'),
    pickupLng: String(r.pickup_lng ?? r.pickup?.lng ?? r.start_lon ?? r.start_lng ?? '0'),
    dropoffAddress:
      r.dropoff_address ?? r.dropoff?.address ?? r.destination_address ?? 'MyLe dropoff',
    dropoffLat: String(r.dropoff_lat ?? r.dropoff?.lat ?? r.destination_lat ?? '0'),
    dropoffLng: String(
      r.dropoff_lng ?? r.dropoff?.lng ?? r.destination_lon ?? r.destination_lng ?? '0',
    ),
    passengerName:
      r.passenger_name ?? r.rider?.name ?? r.passenger?.name ?? 'MyLe passenger',
    passengerPhone:
      r.passenger_phone ?? r.rider?.phone ?? r.rider?.phone_number ?? r.passenger?.phone ?? '',
    scheduledTime: r.scheduled_at ?? r.pickup_at ?? r.pickup_time
      ? new Date(r.scheduled_at ?? r.pickup_at ?? r.pickup_time)
      : null,
  };
}

// ─── Importer ─────────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handleRideEvent(eventName: string, payload: any): Promise<void> {
  socketStatus.lastEventAt = new Date();
  socketStatus.tripsReceived++;

  logger.info(
    { event: eventName, preview: JSON.stringify(payload).slice(0, 500) },
    'MyLe socket: ride event received',
  );

  const normalised = normaliseSocketRide(payload);
  if (!normalised) {
    logger.warn({ payload }, 'MyLe socket: could not normalise ride payload');
    return;
  }

  const existing = await db
    .select({ id: mtaTripsTable.id })
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.brokerTripId, normalised.brokerTripId))
    .limit(1);

  if (existing.length > 0) {
    await recordBrokerPayload(existing[0]!.id, 'myle-socket', payload);
    return;
  }

  const defaultCopayCents = await getDefaultCopayCents('myle');
  const [inserted] = await db
    .insert(mtaTripsTable)
    .values({
      brokerTripId:   normalised.brokerTripId,
      broker:         'myle',
      brokerData: brokerSnapshot('myle-socket', payload),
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

  logger.info(
    { id: inserted.id, brokerTripId: normalised.brokerTripId, event: eventName },
    'MyLe socket: trip imported',
  );

  startMatchingFlow(inserted.id).catch((err) =>
    logger.error({ err, tripId: inserted.id }, 'Matching engine error for MyLe socket trip'),
  );
}

// ─── Connection ───────────────────────────────────────────────────────────────

/**
 * Single-flight connect: does nothing if a live socket already exists.
 * All deferred retries should be tracked at module scope (not inside this fn).
 */
function connect(): void {
  if (stopped) return;

  // Single-flight guard — don't stack sockets
  if (socket !== null) {
    logger.debug('MyLe socket: connect() called but socket already exists, ignoring');
    return;
  }

  const token = getToken();
  if (!token) {
    logger.warn('MyLe socket: no token — will retry in 60s');
    socketStatus.lastError = 'No token';
    // Schedule a single retry; clear any previous one first
    if (noTokenRetryTimer !== null) { clearTimeout(noTokenRetryTimer); }
    noTokenRetryTimer = setTimeout(() => {
      noTokenRetryTimer = null;
      if (!stopped) connect();
    }, 60_000);
    return;
  }

  socketStatus.connectAttempts++;
  logger.info(
    { attempt: socketStatus.connectAttempts },
    'MyLe socket: connecting to admin-ws.myle.tech',
  );

  socket = io(`${MYLE_SOCKET_URL}?token=${token}`, {
    transports: ['websocket'],
    secure: true,
    reconnection: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 30_000,
    reconnectionAttempts: Infinity,
  });

  socket.on('connect', () => {
    socketStatus.connected = true;
    socketStatus.needsReauth = false;
    socketStatus.lastConnectedAt = new Date();
    socketStatus.lastError = null;
    logger.info('MyLe socket: connected');
    scheduleExpiryWarning();
  });

  socket.on('disconnect', (reason) => {
    socketStatus.connected = false;
    logger.warn({ reason }, 'MyLe socket: disconnected');
    // socket.io handles reconnection automatically (reconnection: true)
    // unless we set socket=null (expiry/unauthorized paths)
  });

  socket.on('connect_error', (err) => {
    socketStatus.connected = false;
    socketStatus.lastError = err.message;
    logger.warn({ err: err.message }, 'MyLe socket: connect error');
  });

  // Server rejected the token mid-session
  socket.on('unauthorized', (reason: unknown) => {
    const msg = typeof reason === 'string' ? reason
      : reason instanceof Error ? reason.message
      : JSON.stringify(reason);
    logger.warn({ reason: msg }, 'MyLe socket: server rejected token — re-authentication needed');
    if (expiryTimer !== null) { clearTimeout(expiryTimer); expiryTimer = null; }
    socketStatus.needsReauth = true;
    socketStatus.connected = false;
    socketStatus.lastError = 'Token rejected by server — please re-authenticate via admin panel';
    // Null out before disconnect so the 'disconnect' handler doesn't see a stale reference
    const s = socket;
    socket = null;
    s?.disconnect();
  });

  for (const event of RIDE_EVENTS) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    socket.on(event, (payload: any) => {
      handleRideEvent(event, payload).catch((err) =>
        logger.error({ err, event }, 'MyLe socket: error handling ride event'),
      );
    });
  }

  socket.onAny((event, ...args) => {
    if (!RIDE_EVENTS.includes(event as typeof RIDE_EVENTS[number]) && event !== 'unauthorized') {
      logger.debug(
        { event, preview: JSON.stringify(args).slice(0, 200) },
        'MyLe socket: unknown event (discovery)',
      );
    }
  });
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function startMyleSocket(): void {
  stopped = false;
  socketStatus.running = true;

  if (!hasToken()) {
    logger.warn('MyLe socket: no token yet — will connect once authenticated');
    socketStatus.lastError = 'Waiting for authentication';

    // Clear any stale wait timer before starting a new one
    if (authWaitTimer !== null) { clearInterval(authWaitTimer); }
    authWaitTimer = setInterval(() => {
      if (stopped) { clearInterval(authWaitTimer!); authWaitTimer = null; return; }
      if (hasToken()) {
        clearInterval(authWaitTimer!);
        authWaitTimer = null;
        connect();
      }
    }, 5_000);
    return;
  }

  connect();
}

export function stopMyleSocket(): void {
  stopped = true;
  clearAllPendingTimers();
  const s = socket;
  socket = null;
  s?.disconnect();
  socketStatus.running = false;
  socketStatus.connected = false;
}

/**
 * Call after a successful re-auth (verifyOtp) to reconnect with the new token.
 * Cancels every pending timer and starts a fresh single-flight connection.
 */
export function reconnectMyleSocket(): void {
  // Cancel all deferred work before creating a new socket
  clearAllPendingTimers();
  const s = socket;
  socket = null;
  s?.disconnect();
  socketStatus.connected = false;
  socketStatus.needsReauth = false;
  socketStatus.tokenExpiresAt = null;
  if (!stopped) connect();
}
