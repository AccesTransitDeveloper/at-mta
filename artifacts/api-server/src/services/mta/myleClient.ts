/**
 * MyLe REST API client.
 *
 * Handles authentication (email + SMS OTP → JWT) and all API calls.
 * The JWT is persisted to disk so the server can restart without re-auth.
 *
 * Auth flow:
 *   1. Call requestOtp()  → MyLe sends SMS to the registered phone number
 *   2. Dispatcher reads code, calls verifyOtp(code)  → we store the token
 *   3. All subsequent calls use the stored Bearer token
 *   4. On 401 → token expired; status reflects this; dispatcher must re-auth
 */

import { db, kvStoreTable } from '@workspace/db';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger.js';
import {
  MYLE_API_BASE,
  MYLE_OTP_TYPE,
  MYLE_REQUEST_TIMEOUT_MS,
} from './myleConfig.js';

// ─── Session persistence (PostgreSQL kv_store) ────────────────────────────────

const KV_KEY = 'myle_session_token';

let cachedToken: string | null = null;

/** Load the saved token from the database (survives server restarts & deploys). */
export async function loadSavedToken(): Promise<void> {
  try {
    const [row] = await db
      .select()
      .from(kvStoreTable)
      .where(eq(kvStoreTable.key, KV_KEY));

    if (row) {
      cachedToken = row.value;
      logger.info({ updatedAt: row.updatedAt }, 'MyLe: loaded saved session token');
      return;
    }

    // One-time migration: if no DB record yet, check the old file-based session
    await migrateLegacyFileToken();
  } catch (err) {
    logger.warn({ err }, 'MyLe: could not load saved session from DB');
  }
}

/** Migrate token from the old myle-session.json file into the DB (runs once). */
async function migrateLegacyFileToken(): Promise<void> {
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const legacyPath = path.join(process.cwd(), 'myle-session.json');
    if (!fs.existsSync(legacyPath)) return;

    const raw = fs.readFileSync(legacyPath, 'utf8');
    const session = JSON.parse(raw) as { token?: string; savedAt?: string };
    if (!session.token) return;

    cachedToken = session.token;
    await persistToken(session.token);
    logger.info({ savedAt: session.savedAt }, 'MyLe: migrated legacy file token → DB');
  } catch {
    // No file or parse error — not critical
  }
}

async function persistToken(token: string): Promise<void> {
  try {
    await db
      .insert(kvStoreTable)
      .values({ key: KV_KEY, value: token, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: kvStoreTable.key,
        set: { value: token, updatedAt: new Date() },
      });
  } catch (err) {
    logger.warn({ err }, 'MyLe: could not persist session token to DB');
  }
}

export async function clearToken(): Promise<void> {
  cachedToken = null;
  try {
    await db.delete(kvStoreTable).where(eq(kvStoreTable.key, KV_KEY));
  } catch { /* ignore */ }
}

export function hasToken(): boolean {
  return !!cachedToken;
}

/** Return the raw cached token string (used by Socket.IO URL construction). */
export function getToken(): string | null {
  return cachedToken;
}

/**
 * Decode the JWT `exp` claim from the cached token.
 * Returns a Date for when the token expires, or null if unavailable.
 */
export function getTokenExpiry(): Date | null {
  if (!cachedToken) return null;
  try {
    const parts = cachedToken.split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as { exp?: number };
    if (typeof payload.exp !== 'number') return null;
    return new Date(payload.exp * 1000);
  } catch {
    return null;
  }
}

// ─── HTTP helper ──────────────────────────────────────────────────────────────

interface ApiOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  authorized?: boolean;
}

async function apiCall<T = unknown>(endpoint: string, opts: ApiOptions = {}): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  const { method = 'GET', body, authorized = true } = opts;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  if (authorized) {
    if (!cachedToken) {
      return { ok: false, status: 401, error: 'No MyLe token — must authenticate first' };
    }
    headers['Authorization'] = `Bearer ${cachedToken}`;
  }

  try {
    const response = await fetch(`${MYLE_API_BASE}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(MYLE_REQUEST_TIMEOUT_MS),
    });

    if (response.status === 401) {
      logger.warn('MyLe: 401 Unauthorized — token expired or invalid');
      // Don't clear the token automatically; let the caller decide
      const text = await response.text();
      return { ok: false, status: 401, error: `Token expired: ${text.slice(0, 200)}` };
    }

    const text = await response.text();
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = text; }

    if (!response.ok) {
      return { ok: false, status: response.status, error: JSON.stringify(data).slice(0, 300) };
    }

    return { ok: true, data: data as T };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, error: msg };
  }
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

interface OtpRequestResponse {
  status_code: number;
  title: string;
  body: string;
  next_sms_send_after_seconds: number;
}

/**
 * Step 1: trigger SMS OTP.
 * Returns the number of seconds before another SMS can be requested.
 */
export async function requestOtp(): Promise<{ ok: boolean; message: string; cooldownSeconds?: number }> {
  const email    = process.env['MYLE_EMAIL'];
  const password = process.env['MYLE_PASSWORD'];

  if (!email || !password) {
    return { ok: false, message: 'MYLE_EMAIL or MYLE_PASSWORD not set' };
  }

  const result = await apiCall<OtpRequestResponse>('/auth/request', {
    method: 'POST',
    body: { email, password },
    authorized: false,
  });

  if (!result.ok) return { ok: false, message: result.error };

  logger.info({ title: result.data.title }, 'MyLe: OTP requested');
  return {
    ok: true,
    message: result.data.body,
    cooldownSeconds: result.data.next_sms_send_after_seconds,
  };
}

interface AuthVerifyResponse {
  data?: { token?: string; access_token?: string };
  token?: string;
  access_token?: string;
}

/**
 * Step 2: verify OTP code and store the resulting JWT.
 */
export async function verifyOtp(code: string): Promise<{ ok: boolean; message: string }> {
  const email    = process.env['MYLE_EMAIL'];
  const password = process.env['MYLE_PASSWORD'];

  if (!email || !password) {
    return { ok: false, message: 'MYLE_EMAIL or MYLE_PASSWORD not set' };
  }

  const result = await apiCall<AuthVerifyResponse>('/auth/verify', {
    method: 'POST',
    body: {
      email,
      password,
      verification_code: code,
      type: MYLE_OTP_TYPE,
    },
    authorized: false,
  });

  if (!result.ok) return { ok: false, message: result.error };

  // Token may be nested in data.token, data.access_token, or at root
  const raw = result.data;
  const token =
    raw?.data?.token ??
    raw?.data?.access_token ??
    raw?.token ??
    raw?.access_token;

  if (!token || typeof token !== 'string') {
    logger.warn({ raw }, 'MyLe: auth/verify succeeded but could not find token field');
    return { ok: false, message: `Unexpected response shape: ${JSON.stringify(raw).slice(0, 300)}` };
  }

  cachedToken = token;
  persistToken(token).catch((err) => logger.warn({ err }, 'MyLe: async token persist failed'));
  logger.info('MyLe: authenticated successfully, token saved to DB');
  return { ok: true, message: 'Authenticated' };
}

// ─── Rides ────────────────────────────────────────────────────────────────────

export interface MyleRide {
  id: number | string;
  /** Pickup */
  pickup_address?: string;
  pickup_lat?: number | string | null;
  pickup_lng?: number | string | null;
  pickup?: { address?: string; lat?: number; lng?: number };
  /** Dropoff */
  dropoff_address?: string;
  dropoff_lat?: number | string | null;
  dropoff_lng?: number | string | null;
  dropoff?: { address?: string; lat?: number; lng?: number };
  /** Passenger */
  passenger_name?: string;
  passenger_phone?: string;
  rider?: { name?: string; phone?: string; phone_number?: string };
  /** Schedule */
  scheduled_at?: string;
  pickup_time?: string;
  ride_time?: string;
  /** Status */
  status?: string;
  [key: string]: unknown;
}

interface PendingRidesResponse {
  rides?: MyleRide[];
  data?: MyleRide[];
  pending_rides?: MyleRide[];
  results?: MyleRide[];
}

/**
 * Fetch all pending/marketplace rides.
 * Logs the raw response shape on first call so we can refine the mapper.
 */
let _firstPollLogged = false;

export async function getPendingRides(): Promise<
  { ok: true; rides: MyleRide[] } | { ok: false; status: number; error: string }
> {
  const result = await apiCall<PendingRidesResponse | MyleRide[]>('/rides/pending_rides', {
    method: 'GET',
  });

  if (!result.ok) return result;

  const raw = result.data;

  if (!_firstPollLogged) {
    // Log once so we can see the actual shape and refine the mapper
    const preview = JSON.stringify(raw).slice(0, 1000);
    logger.info({ preview }, 'MyLe: first pending_rides response shape');
    _firstPollLogged = true;
  }

  // Normalise — the API might wrap in a key or return an array directly
  let rides: MyleRide[];
  if (Array.isArray(raw)) {
    rides = raw as MyleRide[];
  } else {
    rides =
      (raw as PendingRidesResponse).rides ??
      (raw as PendingRidesResponse).data ??
      (raw as PendingRidesResponse).pending_rides ??
      (raw as PendingRidesResponse).results ??
      [];
  }

  return { ok: true, rides };
}

/**
 * Accept / claim a ride on behalf of the fleet.
 * Body shape TBD — we send ride_id and let MyLe figure out assignment.
 */
export async function acceptRide(
  rideId: number | string,
): Promise<{ ok: boolean; message: string; status?: number }> {
  const result = await apiCall('/assign-rides', {
    method: 'POST',
    body: { ride_id: rideId },
  });

  if (!result.ok) {
    logger.warn({ rideId, error: result.error }, 'MyLe: acceptRide failed');
    return { ok: false, message: result.error, status: result.status };
  }

  logger.info({ rideId }, 'MyLe: ride accepted');
  return { ok: true, message: 'Ride accepted' };
}
