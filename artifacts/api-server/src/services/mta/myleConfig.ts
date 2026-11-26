/**
 * MyLe Dispatcher Portal — API config & endpoint selectors.
 *
 * Base URL discovered from https://dashboard.myle.tech/env.js:
 *   VITE_ROOT_URL: "https://api.dispatch.myle.tech/api/v1"
 *
 * Auth is email+password → SMS OTP → JWT Bearer.
 * Token is stored in myle-session.json next to the server so it survives restarts.
 */

import path from 'node:path';

export const MYLE_API_BASE = 'https://api.dispatch.myle.tech/api/v1';

// File-based token persistence (writable, survives restarts, not in source control)
export const MYLE_SESSION_FILE = path.join(process.cwd(), 'myle-session.json');

// How often to poll for new pending rides
export const MYLE_POLL_INTERVAL_MS = 30_000;

// Abort timeout for individual API calls
export const MYLE_REQUEST_TIMEOUT_MS = 15_000;

// OTP verification type — MyLe sends via SMS
export const MYLE_OTP_TYPE = 'sms';

/**
 * Known endpoints (all relative to MYLE_API_BASE):
 *   POST /auth/request          — send OTP (body: email, password)
 *   POST /auth/verify           — exchange OTP (body: email, password, verification_code, type)
 *   GET  /rides/pending_rides   — list pending / marketplace rides
 *   POST /assign-rides          — assign a ride to a driver (accept on behalf of fleet)
 */
