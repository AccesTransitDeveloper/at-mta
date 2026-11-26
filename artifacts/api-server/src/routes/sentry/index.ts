/**
 * Sentry NEMT Broker Integration
 *
 * Sentry pushes trips to us via the same callback-URL mechanism used by
 * Transintel dispatch software (app.transintel.com:814).  We implement the
 * same interface so the user can replace the Transintel URL in their Sentry
 * "Company Profile → API" settings with our server URL.
 *
 * Endpoints implemented (all validated against SENTRY_API_KEY query param):
 *   POST /api/sentry/trip              ← SaveTripInfo  (Sentry → us)
 *   GET  /api/sentry/work-shifts       ← GetWorkShifts (Sentry queries us)
 *   GET  /api/sentry/vehicle-location  ← GetVehicleLocation
 *   GET  /api/sentry/vehicles          ← FindVehicles
 *   GET  /api/sentry/status            ← health / diagnostics
 */

import { timingSafeEqual } from 'node:crypto';
import { Router, type IRouter, type Request, type Response } from 'express';
import { XMLParser } from 'fast-xml-parser';
import { db, mtaTripsTable, mtaDriversTable } from '@workspace/db';
import { brokerSnapshot } from '../../services/mta/brokerPayload.js';
import { recordBrokerPayload } from '../../services/mta/brokerPayloadStore.js';
import { eq, and, isNotNull } from 'drizzle-orm';
import { startMatchingFlow } from '../../services/mta/matchingEngine.js';
import { logger } from '../../lib/logger.js';
import { getDefaultCopayCents } from '../../services/mta/paymentBreakdown.js';

const router: IRouter = Router();
const xmlParser = new XMLParser({ ignoreAttributes: false, parseTagValue: true });
// Preserve broker values such as phone numbers with leading zeroes in the snapshot.
const payloadXmlParser = new XMLParser({ ignoreAttributes: false, parseTagValue: false, parseAttributeValue: false, trimValues: false });

// ─── Counters ─────────────────────────────────────────────────────────────────
let tripsReceived = 0;
let lastTripAt: Date | null = null;

// ─── Auth helper ──────────────────────────────────────────────────────────────
const EXPECTED_KEY = process.env['SENTRY_API_KEY'];
const EXPECTED_EIN = process.env['SENTRY_COMPANY_EIN'];

function validateKey(req: Request, res: Response): boolean {
  if (!EXPECTED_KEY) {
    logger.error('Sentry: callback rejected because SENTRY_API_KEY is not configured');
    res.status(503).json({ error: 'Sentry integration is not configured' });
    return false;
  }

  const authorization = req.get('authorization');
  const bearerKey = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const headerKey = req.get('x-sentry-api-key');
  const queryKey = typeof req.query['api_key'] === 'string'
    ? req.query['api_key']
    : undefined;
  const suppliedKey = headerKey ?? bearerKey ?? queryKey;

  if (!suppliedKey || !safeEqual(suppliedKey, EXPECTED_KEY)) {
    logger.warn({ path: req.path }, 'Sentry: callback rejected due to invalid authentication');
    res.status(401).send('Unauthorized');
    return false;
  }

  const suppliedEin = typeof req.query['company_ein'] === 'string'
    ? req.query['company_ein']
    : undefined;
  if (EXPECTED_EIN && suppliedEin && !safeEqual(suppliedEin, EXPECTED_EIN)) {
    logger.warn({ path: req.path }, 'Sentry: callback rejected due to invalid company EIN');
    res.status(401).send('Unauthorized');
    return false;
  }

  return true;
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length
    && timingSafeEqual(leftBytes, rightBytes);
}

// ─── Trip field extractor ─────────────────────────────────────────────────────
// Sentry/Transintel uses various XML field names depending on the version.
// We try a list of common synonyms for each logical field.

function pick(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
      return String(obj[k]);
    }
  }
  return '';
}

function flattenXml(parsed: unknown): Record<string, unknown> {
  if (!parsed || typeof parsed !== 'object') return {};
  const obj = parsed as Record<string, unknown>;
  // Unwrap common root wrappers
  for (const wrapper of ['TripInfo', 'Trip', 'SaveTripInfo', 'Request', 'Notification', 'Data']) {
    if (obj[wrapper] && typeof obj[wrapper] === 'object') {
      return flattenXml(obj[wrapper] as Record<string, unknown>);
    }
  }
  return obj;
}

function extractTripFields(raw: Record<string, unknown>) {
  const tripId = pick(raw,
    'TripID', 'trip_id', 'tripId', 'TripId', 'ID', 'Id', 'id',
    'ReservationID', 'ReservationId', 'ConfirmationNumber');

  const pickupAddress = pick(raw,
    'PickupAddress', 'pickup_address', 'PickupAddr', 'PUAddress',
    'FromAddress', 'Origin', 'PickupLocation');

  const dropoffAddress = pick(raw,
    'DropoffAddress', 'dropoff_address', 'DropoffAddr', 'DOAddress',
    'ToAddress', 'Destination', 'DropoffLocation');

  const passengerName = pick(raw,
    'PassengerName', 'passenger_name', 'MemberName', 'ClientName',
    'PatientName', 'RecipientName', 'Name', 'FullName');

  const passengerPhone = pick(raw,
    'PassengerPhone', 'passenger_phone', 'MemberPhone', 'Phone',
    'ContactPhone', 'PhoneNumber', 'CellPhone');

  const scheduledTime = pick(raw,
    'ScheduledTime', 'scheduled_time', 'PickupTime', 'AppointmentTime',
    'ReservationDate', 'TripDate', 'DateTime', 'ScheduledPickupTime');

  const pickupLat = pick(raw,
    'PickupLat', 'pickup_lat', 'OriginLat', 'PULat', 'FromLat');

  const pickupLng = pick(raw,
    'PickupLng', 'pickup_lng', 'OriginLon', 'OriginLng', 'PULon', 'FromLon');

  const dropoffLat = pick(raw,
    'DropoffLat', 'dropoff_lat', 'DestLat', 'DOLat', 'ToLat');

  const dropoffLng = pick(raw,
    'DropoffLng', 'dropoff_lng', 'DestLon', 'DestLng', 'DOLon', 'ToLon');

  const insuranceType = pick(raw,
    'InsuranceType', 'insurance_type', 'PayerType', 'FundingSource',
    'PaymentType', 'Payer', 'BenefitPlan') || 'MTA';

  return {
    tripId, pickupAddress, dropoffAddress, passengerName, passengerPhone,
    scheduledTime, pickupLat, pickupLng, dropoffLat, dropoffLng, insuranceType,
  };
}

function stringifyIncomingBody(body: unknown): string {
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  if (body && typeof body === 'object') return JSON.stringify(body);
  return '';
}

// ─── POST /api/sentry/trip ────────────────────────────────────────────────────
// Receives SaveTripInfo from Sentry.  Raw body logged at debug level so we
// can discover the real field names on first production hit.
router.post('/sentry/trip', async (req, res): Promise<void> => {
  if (!validateKey(req, res)) return;

  // Capture raw body (may be XML, JSON, or form-encoded)
  const rawBody = req.body as string | Buffer | Record<string, unknown>;
  const rawStr = stringifyIncomingBody(rawBody);

  logger.debug({ bytes: Buffer.byteLength(rawStr) }, 'Sentry: trip payload received');

  // Parse
  let fields: Record<string, unknown> = {};
  let brokerPayload: Record<string, unknown> = {};
  try {
    if (rawStr.trimStart().startsWith('<')) {
      const parsed = xmlParser.parse(rawStr) as Record<string, unknown>;
      brokerPayload = payloadXmlParser.parse(rawStr) as Record<string, unknown>;
      fields = flattenXml(parsed);
    } else {
      const json = typeof rawBody === 'object' && !Buffer.isBuffer(rawBody)
        ? (rawBody as Record<string, unknown>)
        : JSON.parse(rawStr) as Record<string, unknown>;
      brokerPayload = json;
      fields = flattenXml(json);
    }
  } catch (err) {
    logger.warn({ err, bytes: Buffer.byteLength(rawStr) }, 'Sentry: trip payload parse error');
    // Still return 200 so Sentry doesn't retry endlessly
    res.status(200).send('OK');
    return;
  }

  logger.info({ fields }, 'Sentry: parsed trip fields');

  const t = extractTripFields(fields);
  const brokerTripId = t.tripId || `sentry-${Date.now()}`;

  // Skip if we already have this trip
  const existing = await db
    .select({ id: mtaTripsTable.id })
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.brokerTripId, brokerTripId));

  if (existing.length > 0) {
    await recordBrokerPayload(existing[0]!.id, 'sentry-webhook', brokerPayload);
    res.status(200).send('OK');
    return;
  }

  // Geocode placeholder if no lat/lng in payload (common with Sentry)
  const pickupLat  = t.pickupLat  || '40.7128';   // NYC fallback — real geocoding TODO
  const pickupLng  = t.pickupLng  || '-74.0060';
  const dropoffLat = t.dropoffLat || '40.7580';
  const dropoffLng = t.dropoffLng || '-73.9855';
  const defaultCopayCents = await getDefaultCopayCents('sentry');

  const [trip] = await db
    .insert(mtaTripsTable)
    .values({
      brokerTripId,
      broker: 'sentry',
      brokerData: brokerSnapshot('sentry-webhook', brokerPayload),
      status: 'pending_match',
      pickupLat,
      pickupLng,
      pickupAddress:  t.pickupAddress  || 'Unknown (Sentry)',
      dropoffLat,
      dropoffLng,
      dropoffAddress: t.dropoffAddress || 'Unknown (Sentry)',
      passengerName:  t.passengerName  || 'Unknown Passenger',
      passengerPhone: t.passengerPhone || '',
      scheduledTime:  t.scheduledTime  ? new Date(t.scheduledTime) : null,
      insuranceType:  t.insuranceType,
      copayCents: defaultCopayCents,
    })
    .returning();

  tripsReceived++;
  lastTripAt = new Date();

  logger.info({ tripId: trip.id, brokerTripId, passengerName: t.passengerName },
    'Sentry: trip imported ✓');

  // Run matching engine in background
  startMatchingFlow(trip.id).catch((err) =>
    logger.error({ err, tripId: trip.id }, 'Sentry: matching flow crashed'),
  );

  // Sentry expects 200 OK, empty body or simple string
  res.status(200).send('OK');
});

// ─── GET /api/sentry/work-shifts ─────────────────────────────────────────────
// Sentry calls this to find out which drivers are currently on shift.
router.get('/sentry/work-shifts', async (req, res): Promise<void> => {
  if (!validateKey(req, res)) return;

  const drivers = await db
    .select()
    .from(mtaDriversTable)
    .where(and(eq(mtaDriversTable.isOnline, true), isNotNull(mtaDriversTable.lat)));

  // Respond in Transintel XML format
  const driversXml = drivers.map((d) => `
    <Driver>
      <DriverID>${escapeXml(d.externalDriverId)}</DriverID>
      <Name>${escapeXml(d.name)}</Name>
      <Vehicle>${escapeXml(d.vehicle)}</Vehicle>
      <Status>${d.isAvailable ? 'Available' : 'Busy'}</Status>
      <Latitude>${d.lat ?? ''}</Latitude>
      <Longitude>${d.lng ?? ''}</Longitude>
      <OnShift>true</OnShift>
    </Driver>`).join('');

  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.send(`<?xml version="1.0" encoding="utf-8"?>
<WorkShifts>
  <CompanyEIN>${escapeXml(EXPECTED_EIN ?? '')}</CompanyEIN>
  <Timestamp>${new Date().toISOString()}</Timestamp>
  <Drivers>${driversXml}
  </Drivers>
</WorkShifts>`);
});

// ─── GET /api/sentry/vehicle-location ────────────────────────────────────────
// Sentry calls this to track a specific vehicle.
router.get('/sentry/vehicle-location', async (req, res): Promise<void> => {
  if (!validateKey(req, res)) return;

  const driverId = req.query['driver_id'] as string | undefined;

  const whereClause = driverId
    ? and(eq(mtaDriversTable.externalDriverId, driverId), isNotNull(mtaDriversTable.lat))
    : isNotNull(mtaDriversTable.lat);

  const drivers = await db.select().from(mtaDriversTable).where(whereClause);

  const locationsXml = drivers.map((d) => `
    <Vehicle>
      <DriverID>${escapeXml(d.externalDriverId)}</DriverID>
      <Name>${escapeXml(d.name)}</Name>
      <Latitude>${d.lat ?? '0'}</Latitude>
      <Longitude>${d.lng ?? '0'}</Longitude>
      <Timestamp>${new Date().toISOString()}</Timestamp>
    </Vehicle>`).join('');

  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.send(`<?xml version="1.0" encoding="utf-8"?>
<VehicleLocations>${locationsXml}
</VehicleLocations>`);
});

// ─── GET /api/sentry/vehicles ─────────────────────────────────────────────────
// Sentry calls FindVehicles for fleet overview.
router.get('/sentry/vehicles', async (req, res): Promise<void> => {
  if (!validateKey(req, res)) return;

  const drivers = await db.select().from(mtaDriversTable);

  const vehiclesXml = drivers.map((d) => `
    <Vehicle>
      <DriverID>${escapeXml(d.externalDriverId)}</DriverID>
      <Name>${escapeXml(d.name)}</Name>
      <VehicleDescription>${escapeXml(d.vehicle)}</VehicleDescription>
      <Status>${d.isOnline ? (d.isAvailable ? 'Available' : 'Busy') : 'Offline'}</Status>
    </Vehicle>`).join('');

  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.send(`<?xml version="1.0" encoding="utf-8"?>
<Fleet>
  <CompanyEIN>${escapeXml(EXPECTED_EIN ?? '')}</CompanyEIN>
  <Vehicles>${vehiclesXml}
  </Vehicles>
</Fleet>`);
});

// ─── GET /api/sentry/status ───────────────────────────────────────────────────
router.get('/sentry/status', (req, res) => {
  if (!validateKey(req, res)) return;

  res.json({
    ok: true,
    broker: 'sentry',
    tripsReceived,
    lastTripAt,
  });
});

// ─── XML escape helper ────────────────────────────────────────────────────────
function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export default router;
