/**
 * MyLe admin routes.
 *
 * GET  /mta/myle/status          — poller status + auth state
 * POST /mta/myle/auth/request    — step 1: trigger SMS OTP
 * POST /mta/myle/auth/verify     — step 2: enter OTP code, store token
 * POST /mta/myle/sync            — immediate poll
 * POST /mta/myle/accept/:rideId  — accept a specific ride (callback from matching engine)
 */

import { Router } from 'express';
import { requestOtp, verifyOtp, acceptRide, hasToken } from '../../services/mta/myleClient.js';
import {
  getMylePollerStatus,
  triggerMylePollNow,
} from '../../services/mta/mylePoller.js';
import {
  getMyleSocketStatus,
  reconnectMyleSocket,
} from '../../services/mta/myleSocket.js';

const router = Router();

/** GET /mta/myle/status */
router.get('/mta/myle/status', (_req, res) => {
  res.json({
    authenticated: hasToken(),
    poller: getMylePollerStatus(),
    socket: getMyleSocketStatus(),
  });
});

/** POST /mta/myle/socket/reconnect — reconnect socket after re-auth */
router.post('/mta/myle/socket/reconnect', (_req, res) => {
  reconnectMyleSocket();
  res.json({ ok: true, message: 'MyLe socket reconnecting…' });
});

/**
 * POST /mta/myle/auth/request
 * Sends an SMS OTP to the registered phone number.
 * No body needed — credentials come from env.
 */
router.post('/mta/myle/auth/request', async (_req, res) => {
  const result = await requestOtp();
  res.status(result.ok ? 200 : 502).json(result);
});

/**
 * POST /mta/myle/auth/verify
 * Body: { code: string }
 * Verifies the SMS OTP and stores the resulting JWT.
 */
router.post('/mta/myle/auth/verify', async (req, res) => {
  const { code } = req.body as { code?: string };
  if (!code || typeof code !== 'string' || code.trim().length === 0) {
    res.status(400).json({ ok: false, message: 'code is required' });
    return;
  }

  const result = await verifyOtp(code.trim());
  if (result.ok) {
    // Reconnect socket immediately with the fresh token and reset expiry timer
    reconnectMyleSocket();
  }
  res.status(result.ok ? 200 : 502).json(result);
});

/** POST /mta/myle/sync — trigger immediate poll */
router.post('/mta/myle/sync', async (_req, res) => {
  try {
    await triggerMylePollNow();
    res.json({ ok: true, poller: getMylePollerStatus() });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  }
});

/**
 * POST /mta/myle/accept/:rideId
 * Called by the matching engine (or manually) when a driver accepts a trip.
 * Notifies MyLe that the ride is taken.
 */
router.post('/mta/myle/accept/:rideId', async (req, res) => {
  const { rideId } = req.params;
  if (!rideId) {
    res.status(400).json({ ok: false, message: 'rideId is required' });
    return;
  }

  const result = await acceptRide(rideId);
  res.status(result.ok ? 200 : 502).json(result);
});

export default router;
