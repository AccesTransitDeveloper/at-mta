import { Router } from 'express';
import { db, mtaTripsTable } from '@workspace/db';
import { and, eq } from 'drizzle-orm';
import {
  getStreamStatus,
  reconnectTripLinkStream,
} from '../../services/mta/triplinkStream.js';
import {
  getPollerStatus,
  triggerPollNow,
} from '../../services/mta/triplinkPoller.js';
import {
  getBookingStatus,
  discoverBookingMethod,
  bookTripOnTripLink,
  resetBookingProbe,
} from '../../services/mta/triplinkBooking.js';
import { enrichTripDetails } from '../../services/mta/triplinkEnricher.js';
import {
  TRIPLINK_API_BASE,
  tripLinkHeaders,
  encodeGrpcWebText,
  decodeRawProto,
  fieldAsString,
} from '../../services/mta/triplinkClient.js';

const router = Router();

/** GET /mta/triplink/status — stream + poller + booking health */
router.get('/mta/triplink/status', (_req, res) => {
  res.json({
    stream:  getStreamStatus(),
    poller:  getPollerStatus(),
    booking: getBookingStatus(),
  });
});

/** POST /mta/triplink/reconnect — manually force stream reconnect */
router.post('/mta/triplink/reconnect', (_req, res) => {
  reconnectTripLinkStream();
  res.json({ ok: true, message: 'Reconnecting TripLink stream…' });
});

/** POST /mta/triplink/sync — trigger an immediate poll */
router.post('/mta/triplink/sync', async (_req, res) => {
  try {
    await triggerPollNow();
    res.json({ ok: true, poller: getPollerStatus() });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  }
});

/** GET /mta/triplink/test-auth — verify JWT is still valid */
router.get('/mta/triplink/test-auth', async (_req, res) => {
  try {
    const response = await fetch(
      `${TRIPLINK_API_BASE}/services.v1.UserService/GetMyUser`,
      {
        method: 'POST',
        headers: tripLinkHeaders(),
        body: encodeGrpcWebText(Buffer.alloc(0)),
        signal: AbortSignal.timeout(10_000),
      },
    );

    const text = await response.text();
    if (!response.ok) {
      res.status(502).json({ ok: false, httpStatus: response.status, body: text.slice(0, 300) });
      return;
    }

    const bytes = Buffer.from(text, 'base64');
    if (bytes.length >= 5) {
      const msgLen   = bytes.readUInt32BE(1);
      const msgBytes = bytes.slice(5, 5 + msgLen);
      const fields   = decodeRawProto(msgBytes);

      const rawFields: Record<number, string> = {};
      for (const [num, arr] of fields.entries()) {
        for (const f of arr) {
          rawFields[num] = f.value instanceof Buffer
            ? f.value.toString('utf8')
            : String(f.value);
        }
      }
      res.json({ ok: true, httpStatus: response.status, name: fieldAsString(fields, 2), rawFields });
    } else {
      res.json({ ok: true, httpStatus: response.status });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  }
});

/** POST /mta/triplink/probe-booking — discover the booking method name */
router.post('/mta/triplink/probe-booking', async (_req, res) => {
  resetBookingProbe();
  const method = await discoverBookingMethod();
  res.json({ found: !!method, method, booking: getBookingStatus() });
});

/**
 * POST /mta/triplink/book-trip — manually trigger auto-booking for a trip.
 * Body: { brokerTripId: string, driverExternalId?: string }
 */
router.post('/mta/triplink/book-trip', async (req, res) => {
  const { brokerTripId, driverExternalId } = req.body as {
    brokerTripId?: string;
    driverExternalId?: string;
  };
  if (!brokerTripId) {
    res.status(400).json({ ok: false, error: 'brokerTripId is required' });
    return;
  }
  const result = await bookTripOnTripLink(brokerTripId, driverExternalId);
  res.status(result.ok ? 200 : 502).json(result);
});

/**
 * POST /mta/triplink/enrich/:tripId
 * Manually re-run TripGet enrichment (addresses + geocoding) on a specific DB trip.
 * Useful when a new trip is visible in Marketplace with placeholder addresses
 * and you want to try fetching real details without waiting for the next import.
 */
router.post('/mta/triplink/enrich/:tripId', async (req, res) => {
  const dbTripId = parseInt(req.params.tripId ?? '', 10);
  if (isNaN(dbTripId)) {
    res.status(400).json({ ok: false, error: 'tripId must be a number' });
    return;
  }
  try {
    const rows = await db
      .select({ id: mtaTripsTable.id, brokerTripId: mtaTripsTable.brokerTripId })
      .from(mtaTripsTable)
      .where(and(eq(mtaTripsTable.id, dbTripId), eq(mtaTripsTable.broker, 'triplink')))
      .limit(1);

    if (!rows.length) {
      res.status(404).json({ ok: false, error: `No TripLink trip found with id=${dbTripId}` });
      return;
    }

    const { brokerTripId } = rows[0];
    // Fire-and-forget — the result will show up in logs
    enrichTripDetails(brokerTripId, dbTripId).catch(() => { /* already logged internally */ });
    res.json({ ok: true, message: `Enrichment triggered for trip ${dbTripId} (brokerTripId=${brokerTripId})` });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  }
});

export default router;
