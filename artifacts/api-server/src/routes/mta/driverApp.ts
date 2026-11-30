import { Router, type IRouter, type RequestHandler } from "express";
import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod/v4";
import {
  db,
  mtaDriversTable,
  mtaCommissionsTable,
  mtaTripsTable,
} from "@workspace/db";
import { notifyBroker } from "../../services/mta/brokerNotifier.js";
import { createPendingCommission } from "../../services/mta/commissionService.js";
import { bookTripOnTripLink } from "../../services/mta/triplinkBooking.js";
import { acceptRide as myleAcceptRide } from "../../services/mta/myleClient.js";
import { startMatchingFlow } from "../../services/mta/matchingEngine.js";
import { dutyAllowsRoute } from "../../services/mta/drivingTime.js";
import {
  calculatePaymentBreakdown,
  getCommissionRateBps,
} from "../../services/mta/paymentBreakdown.js";

const router: IRouter = Router();
const CORE_DRIVER_AUTH_URL = process.env.CORE_DRIVER_AUTH_URL
  ?? "https://api.accessibletransit.com/api/auth/get_entity_detail";
const CORE_TIMEOUT_MS = 5_000;
const LOCATION_MAX_AGE_MS = 2 * 60_000;
const LOCATION_MAX_FUTURE_MS = 30_000;
const LOCATION_MIN_INTERVAL_MS = 5_000;
const CORE_DOCUMENT_STATUS_ACCEPTED = 30;
const CORE_DRIVER_ENTITY_TYPE = 3; // Core Entity.DRIVER

interface CoreEntity {
  id: string;
  type: number;
  firstName?: string;
  lastName?: string;
  phone?: string;
  countryPhoneCode?: string;
  vehicleType?: { name?: string };
}

interface CoreDocs {
  documentStatus: number | null;
  profileStatus: boolean | null;
  countryStatus: boolean | null;
  cityStatus: boolean | null;
  vehicleStatus: boolean | null;
  vehicleDocumentStatus: number | null;
  ready: boolean;
}
interface DriverIdentity {
  externalDriverId: string;
  entity: CoreEntity;
  docs: CoreDocs;
}

const consentBody = z.object({
  accepted: z.boolean(),
  termsVersion: z.string().trim().min(1).max(80),
  driver: z.object({
    name: z.string().trim().min(1).max(160),
    phone: z.string().trim().min(1).max(40),
    vehicle: z.string().trim().min(1).max(120),
    licensePlate: z.string().trim().max(32).optional(),
    tlcLicenseNumber: z.string().trim().max(64).optional(),
  }).optional(),
});

const locationBody = z.discriminatedUnion("online", [
  z.object({
    online: z.literal(false),
    available: z.literal(false),
  }).strict(),
  z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    timestamp: z.string().datetime({ offset: true }),
    online: z.literal(true),
    available: z.boolean(),
  }).strict(),
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function readCoreJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function driverStatusUrl(): string {
  const statusUrl = new URL(CORE_DRIVER_AUTH_URL);
  statusUrl.pathname = "/api/auth/driver/information_status";
  statusUrl.search = "";
  return statusUrl.toString();
}

const authenticateCoreDriver: RequestHandler = async (req, res, next) => {
  const authorization = req.get("authorization");
  const bearer = authorization?.match(/^Bearer\s+([^\s]+)$/i)?.[1];
  if (!bearer) {
    res.status(401).json({ error: "A Core bearer token is required" });
    return;
  }

  try {
    const detailResponse = await fetch(CORE_DRIVER_AUTH_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(CORE_TIMEOUT_MS),
    });
    const detailBody = await readCoreJson(detailResponse);
    if (!detailResponse.ok) {
      res.status(detailResponse.status === 401 || detailResponse.status === 403 ? 401 : 503)
        .json({ error: "Core authentication could not verify this driver" });
      return;
    }

    const entity = isRecord(detailBody) && isRecord(detailBody.data)
      && isRecord(detailBody.data.entity)
      ? detailBody.data.entity
      : null;
    if (
      !entity
      || typeof entity.id !== "string"
      || entity.id.trim().length === 0
      || typeof entity.type !== "number"
      || !Number.isSafeInteger(entity.type)
      || entity.type !== CORE_DRIVER_ENTITY_TYPE
    ) {
      res.status(401).json({ error: "Core did not return an authenticated driver entity" });
      return;
    }

    // Core's driver-only information-status route below independently checks
    // the bearer against Entity.DRIVER. The numeric entity type is also
    // validated above so malformed/absent Core identities fail closed.
    // This endpoint is restricted to drivers in Core. A valid entity-detail
    // response alone is not sufficient proof that the bearer belongs to a driver.
    const statusResponse = await fetch(driverStatusUrl(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(CORE_TIMEOUT_MS),
    });
    if (!statusResponse.ok) {
      res.status(statusResponse.status === 401 || statusResponse.status === 403 ? 403 : 503)
        .json({ error: "Core driver authorization could not be verified" });
      return;
    }
    // Consume the response without returning or logging Core's potentially
    // sensitive driver-document payload.
    const statusBody = await readCoreJson(statusResponse);

    const coreEntity: CoreEntity = entity as unknown as CoreEntity;
    const statusData = isRecord(statusBody) && isRecord(statusBody.data)
      ? statusBody.data
      : {};
    const informationStatus = isRecord(statusData.informationStatus)
      ? statusData.informationStatus
      : {};
    const documentStatus = typeof informationStatus.documentStatus === "number"
      && Number.isSafeInteger(informationStatus.documentStatus)
      ? informationStatus.documentStatus
      : null;
    const vehicleDocumentStatus = typeof informationStatus.vehicleDocumentStatus === "number"
      && Number.isSafeInteger(informationStatus.vehicleDocumentStatus)
      ? informationStatus.vehicleDocumentStatus
      : null;
    const profileStatus = typeof informationStatus.profileStatus === "boolean"
      ? informationStatus.profileStatus
      : null;
    const countryStatus = typeof informationStatus.countryStatus === "boolean"
      ? informationStatus.countryStatus
      : null;
    const cityStatus = typeof informationStatus.cityStatus === "boolean"
      ? informationStatus.cityStatus
      : null;
    const vehicleStatus = typeof informationStatus.vehicleStatus === "boolean"
      ? informationStatus.vehicleStatus
      : null;
    const docs: CoreDocs = {
      documentStatus,
      profileStatus,
      countryStatus,
      cityStatus,
      vehicleStatus,
      vehicleDocumentStatus,
      ready: isRecord(informationStatus.driverCompliance)
        && (informationStatus.driverCompliance.managed === false ||
          informationStatus.driverCompliance.mtaAllowed === true)
        && documentStatus === CORE_DOCUMENT_STATUS_ACCEPTED
        && profileStatus === true
        && countryStatus === true
        && cityStatus === true
        && vehicleStatus === true
        && vehicleDocumentStatus === CORE_DOCUMENT_STATUS_ACCEPTED,
    };
    const identity: DriverIdentity = {
      externalDriverId: coreEntity.id,
      entity: coreEntity,
      docs,
    };
    res.locals.driverIdentity = identity;
    try {
      await db
        .update(mtaDriversTable)
        .set({
          coreDocsReady: docs.ready,
          coreDocsUpdatedAt: new Date(),
        })
        .where(eq(mtaDriversTable.externalDriverId, identity.externalDriverId));
    } catch {
      res.status(503).json({ error: "Driver readiness could not be verified" });
      return;
    }
    next();
  } catch {
    // Deliberately omit fetch errors: request errors can contain sensitive
    // upstream information, while the bearer token is never logged.
    res.status(503).json({ error: "Core authentication service is unavailable" });
  }
};

function identityFromResponse(res: Parameters<RequestHandler>[1]): DriverIdentity {
  return res.locals.driverIdentity as DriverIdentity;
}

function coreName(entity: CoreEntity): string | undefined {
  const name = [entity.firstName, entity.lastName]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(" ")
    .trim();
  return name || undefined;
}

function isDefinitiveTripLinkRejection(grpcStatus: number): boolean {
  // These statuses describe requests TripLink definitively rejected before
  // booking. Other non-zero statuses may follow a successful remote mutation,
  // so they remain pending for manual reconciliation.
  return [3, 5, 7, 9, 11, 12, 16].includes(grpcStatus);
}

function isUncertainMyleResult(status: number | undefined): boolean {
  return status === undefined
    || status === 0
    || status === 408
    || status === 409
    || status === 425
    || status >= 500;
}

function requiresPartnerConfirmation(trip: { broker: string; brokerTripId: string }): boolean {
  return (trip.broker === "triplink" || trip.broker === "myle")
    && trip.brokerTripId.trim().length > 0;
}

router.use("/mta/driver-app", authenticateCoreDriver);

router.post("/mta/driver-app/consent", async (req, res): Promise<void> => {
  const parsed = consentBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const identity = identityFromResponse(res);
  const now = new Date();
  const [existing] = await db
    .select()
    .from(mtaDriversTable)
    .where(eq(mtaDriversTable.externalDriverId, identity.externalDriverId))
    .limit(1);

  if (!parsed.data.accepted) {
    if (!existing) {
      res.json({
        mtaEnabled: false,
        mtaReady: false,
        docs: identity.docs,
        consentRevokedAt: now.toISOString(),
      });
      return;
    }

    const activeOfferTripId = existing.activeOfferTripId;
    await db.transaction(async (tx) => {
      if (activeOfferTripId !== null) {
        await tx
          .update(mtaTripsTable)
          .set({
            status: "pending_match",
            assignedDriverId: null,
            assignedDriverName: null,
            assignedDriverVehicle: null,
            rejectedDriverIds: sql`array_append(${mtaTripsTable.rejectedDriverIds}, ${identity.externalDriverId})`,
          })
          .where(
            and(
              eq(mtaTripsTable.id, activeOfferTripId),
              eq(mtaTripsTable.status, "offered"),
              eq(mtaTripsTable.assignedDriverId, identity.externalDriverId),
            ),
          );
      }
      await tx
        .update(mtaDriversTable)
        .set({
          mtaConsentAccepted: false,
          mtaConsentVersion: parsed.data.termsVersion,
          mtaConsentRevokedAt: now,
          isOnline: false,
          isAvailable: false,
          activeOfferTripId: null,
          offerExpiresAt: null,
        })
        .where(eq(mtaDriversTable.id, existing.id));
    });

    if (activeOfferTripId !== null) {
      startMatchingFlow(activeOfferTripId).catch((err) =>
        req.log.error({ tripId: activeOfferTripId, err }, "Driver consent revocation rematch failed"),
      );
    }
    res.json({
      mtaEnabled: false,
      mtaReady: false,
      docs: identity.docs,
      consentRevokedAt: now.toISOString(),
    });
    return;
  }

  const input = parsed.data.driver;
  const name = input?.name ?? coreName(identity.entity) ?? existing?.name;
  const phone = input?.phone
    ?? (identity.entity.phone
      ? `${identity.entity.countryPhoneCode ?? ""}${identity.entity.phone}`
      : undefined)
    ?? existing?.phone;
  const vehicle = input?.vehicle ?? identity.entity.vehicleType?.name ?? existing?.vehicle;
  if (!name || !phone || !vehicle) {
    res.status(422).json({
      error: "Driver name, phone, and vehicle are required to enable MTA offers",
    });
    return;
  }

  const consentValues = {
    externalDriverId: identity.externalDriverId,
    name,
    phone,
    vehicle,
    licensePlate: input?.licensePlate ?? existing?.licensePlate ?? null,
    tlcLicenseNumber: input?.tlcLicenseNumber ?? existing?.tlcLicenseNumber ?? null,
    mtaConsentAccepted: true,
    mtaConsentVersion: parsed.data.termsVersion,
    mtaConsentAcceptedAt: now,
    mtaConsentRevokedAt: null,
    coreDocsReady: identity.docs.ready,
    coreDocsUpdatedAt: now,
    isOnline: false,
    isAvailable: false,
  };
  await db
    .insert(mtaDriversTable)
    .values({
      ...consentValues,
      // Required when creating a row; actual vehicle details were verified
      // above from Core or the authenticated driver's submitted profile.
      pushEndpoint: existing?.pushEndpoint ?? null,
    })
    .onConflictDoUpdate({
      target: mtaDriversTable.externalDriverId,
      set: {
        name: consentValues.name,
        phone: consentValues.phone,
        vehicle: consentValues.vehicle,
        licensePlate: consentValues.licensePlate,
        tlcLicenseNumber: consentValues.tlcLicenseNumber,
        mtaConsentAccepted: true,
        mtaConsentVersion: parsed.data.termsVersion,
        mtaConsentAcceptedAt: now,
        mtaConsentRevokedAt: null,
        coreDocsReady: identity.docs.ready,
        coreDocsUpdatedAt: now,
        isOnline: false,
        isAvailable: false,
      },
    })
    .returning({ id: mtaDriversTable.id });

  res.json({
    mtaEnabled: true,
    mtaReady: Boolean(identity.docs.ready && name.trim() && phone.trim() && vehicle.trim()),
    docs: identity.docs,
    consentVersion: parsed.data.termsVersion,
    consentedAt: now.toISOString(),
  });
});

router.get("/mta/driver-app/status", async (_req, res): Promise<void> => {
  const identity = identityFromResponse(res);
  const [driver] = await db
    .select({
      mtaConsentAccepted: mtaDriversTable.mtaConsentAccepted,
      isOnline: mtaDriversTable.isOnline,
      isAvailable: mtaDriversTable.isAvailable,
      locationUpdatedAt: mtaDriversTable.locationUpdatedAt,
      name: mtaDriversTable.name,
      phone: mtaDriversTable.phone,
      vehicle: mtaDriversTable.vehicle,
      activeTripId: mtaDriversTable.activeTripId,
      activeTripStatus: mtaTripsTable.status,
      partnerConfirmationStatus: mtaTripsTable.partnerConfirmationStatus,
      partnerConfirmationAttemptedAt: mtaTripsTable.partnerConfirmationAttemptedAt,
      partnerConfirmationError: mtaTripsTable.partnerConfirmationError,
    })
    .from(mtaDriversTable)
    .leftJoin(mtaTripsTable, eq(mtaDriversTable.activeTripId, mtaTripsTable.id))
    .where(eq(mtaDriversTable.externalDriverId, identity.externalDriverId))
    .limit(1);
  const freshAfter = Date.now() - LOCATION_MAX_AGE_MS;
  const locationFresh = driver?.locationUpdatedAt
    ? driver.locationUpdatedAt.getTime() >= freshAfter
    : false;
  const mtaEnabled = driver?.mtaConsentAccepted ?? false;
  const activeTrip = driver?.activeTripId !== null
    && driver?.activeTripId !== undefined
    && driver.activeTripStatus
    ? {
        tripId: driver.activeTripId,
        status: driver.activeTripStatus,
        partnerConfirmationStatus: driver.partnerConfirmationStatus
          ?? (driver.activeTripStatus === "booked" ? "pending" : "not_applicable"),
        partnerConfirmationAttemptedAt:
          driver.partnerConfirmationAttemptedAt?.toISOString() ?? null,
        partnerConfirmationError: driver.partnerConfirmationError,
      }
    : null;
  res.json({
    mtaEnabled,
    mtaReady: Boolean(
      mtaEnabled
      && driver?.name.trim()
      && driver.phone.trim()
      && driver.vehicle.trim()
      && identity.docs.ready,
    ),
    online: Boolean(mtaEnabled && driver?.isOnline && locationFresh),
    available: Boolean(mtaEnabled && driver?.isAvailable && locationFresh),
    locationUpdatedAt: driver?.locationUpdatedAt?.toISOString() ?? null,
    activeTrip,
    partnerConfirmationStatus: activeTrip?.partnerConfirmationStatus ?? null,
    docs: identity.docs,
  });
});

router.post("/mta/driver-app/location", async (req, res): Promise<void> => {
  const parsed = locationBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const identity = identityFromResponse(res);
  const now = new Date();

  // Going offline is an availability operation, not a location report. It
  // always bypasses location freshness and rate limiting so a driver can stop
  // receiving offers even after being throttled or having stale GPS data.
  if (!parsed.data.online) {
    const [existingDriver] = await db
      .select({
        id: mtaDriversTable.id,
        activeOfferTripId: mtaDriversTable.activeOfferTripId,
      })
      .from(mtaDriversTable)
      .where(eq(mtaDriversTable.externalDriverId, identity.externalDriverId))
      .limit(1);
    if (existingDriver) {
      await db.transaction(async (tx) => {
        if (existingDriver.activeOfferTripId !== null) {
          await tx
            .update(mtaTripsTable)
            .set({
              status: "pending_match",
              assignedDriverId: null,
              assignedDriverName: null,
              assignedDriverVehicle: null,
              rejectedDriverIds: sql`array_append(${mtaTripsTable.rejectedDriverIds}, ${identity.externalDriverId})`,
            })
            .where(
              and(
                eq(mtaTripsTable.id, existingDriver.activeOfferTripId),
                eq(mtaTripsTable.status, "offered"),
                eq(mtaTripsTable.assignedDriverId, identity.externalDriverId),
              ),
            );
        }
        await tx
          .update(mtaDriversTable)
          .set({
            isOnline: false,
            isAvailable: false,
            activeOfferTripId: null,
            offerExpiresAt: null,
          })
          .where(eq(mtaDriversTable.id, existingDriver.id));
      });
      if (existingDriver.activeOfferTripId !== null) {
        startMatchingFlow(existingDriver.activeOfferTripId).catch((err) =>
          req.log.error(
            { tripId: existingDriver.activeOfferTripId, driverId: existingDriver.id, err },
            "Driver offline rematch failed",
          ),
        );
      }
    }
    res.json({
      online: false,
      available: false,
      locationUpdatedAt: null,
    });
    return;
  }

  const reportedAt = new Date(parsed.data.timestamp);
  const ageMs = now.getTime() - reportedAt.getTime();
  if (ageMs > LOCATION_MAX_AGE_MS || ageMs < -LOCATION_MAX_FUTURE_MS) {
    res.status(400).json({ error: "Location timestamp is stale or too far in the future" });
    return;
  }

  const [existing] = await db
    .select({
      mtaConsentAccepted: mtaDriversTable.mtaConsentAccepted,
      coreDocsReady: mtaDriversTable.coreDocsReady,
      coreDocsUpdatedAt: mtaDriversTable.coreDocsUpdatedAt,
      activeTripId: mtaDriversTable.activeTripId,
    })
    .from(mtaDriversTable)
    .where(eq(mtaDriversTable.externalDriverId, identity.externalDriverId))
    .limit(1);
  if (!existing?.mtaConsentAccepted) {
    res.status(403).json({ error: "MTA consent is required before going online" });
    return;
  }
  // Do not stop GPS or completion of an already accepted trip at the limit,
  // including when Core is temporarily unavailable.
  if (existing.activeTripId === null && !(await dutyAllowsRoute(res, identity.externalDriverId))) return;
  if (
    parsed.data.available
    && (
      !identity.docs.ready
      || !existing.coreDocsReady
      || !existing.coreDocsUpdatedAt
      || now.getTime() - existing.coreDocsUpdatedAt.getTime() > LOCATION_MAX_AGE_MS
    )
  ) {
    res.status(403).json({ error: "Core driver documents must be complete before becoming available" });
    return;
  }

  const [driver] = await db
    .update(mtaDriversTable)
    .set({
      lat: String(parsed.data.lat),
      lng: String(parsed.data.lng),
      locationUpdatedAt: now,
      isOnline: parsed.data.online,
      isAvailable: sql<boolean>`${parsed.data.available} AND ${mtaDriversTable.activeTripId} IS NULL
        AND ${mtaDriversTable.activeOfferTripId} IS NULL`,
    })
    .where(
      and(
        eq(mtaDriversTable.externalDriverId, identity.externalDriverId),
        eq(mtaDriversTable.mtaConsentAccepted, true),
        ...(parsed.data.available ? [
          eq(mtaDriversTable.coreDocsReady, true),
          gt(
            mtaDriversTable.coreDocsUpdatedAt,
            new Date(now.getTime() - LOCATION_MAX_AGE_MS),
          ),
        ] : []),
        or(
          isNull(mtaDriversTable.locationUpdatedAt),
          lt(
            mtaDriversTable.locationUpdatedAt,
            new Date(now.getTime() - LOCATION_MIN_INTERVAL_MS),
          ),
        ),
      ),
    )
    .returning({
      isOnline: mtaDriversTable.isOnline,
      isAvailable: mtaDriversTable.isAvailable,
      locationUpdatedAt: mtaDriversTable.locationUpdatedAt,
    });
  if (!driver) {
    res.status(429).json({ error: "Location updates are limited to one every five seconds" });
    return;
  }
  res.json({
    online: driver.isOnline,
    available: driver.isAvailable,
    locationUpdatedAt: driver.locationUpdatedAt?.toISOString() ?? now.toISOString(),
  });
});

router.get("/mta/driver-app/offers", async (_req, res): Promise<void> => {
  if (!(await dutyAllowsRoute(res, identityFromResponse(res).externalDriverId))) return;
  const identity = identityFromResponse(res);
  const now = new Date();
  const [offer] = await db
    .select({
      offerExpiresAt: mtaDriversTable.offerExpiresAt,
      tripId: mtaTripsTable.id,
      pickupAddress: mtaTripsTable.pickupAddress,
      pickupLat: mtaTripsTable.pickupLat,
      pickupLng: mtaTripsTable.pickupLng,
      dropoffAddress: mtaTripsTable.dropoffAddress,
      dropoffLat: mtaTripsTable.dropoffLat,
      dropoffLng: mtaTripsTable.dropoffLng,
      scheduledTime: mtaTripsTable.scheduledTime,
      currency: sql<string>`'USD'`,
      fareCents: mtaTripsTable.fareCents,
      copayCents: mtaTripsTable.copayCents,
      commissionRateBps: mtaCommissionsTable.commissionRateBps,
      partner: mtaTripsTable.broker,
    })
    .from(mtaDriversTable)
    .innerJoin(
      mtaTripsTable,
      eq(mtaDriversTable.activeOfferTripId, mtaTripsTable.id),
    )
    .leftJoin(
      mtaCommissionsTable,
      eq(mtaCommissionsTable.mtaTripId, mtaTripsTable.id),
    )
    .where(
      and(
        eq(mtaDriversTable.externalDriverId, identity.externalDriverId),
        eq(mtaDriversTable.mtaConsentAccepted, true),
        eq(mtaDriversTable.isOnline, true),
        eq(mtaDriversTable.coreDocsReady, true),
        gt(mtaDriversTable.coreDocsUpdatedAt, new Date(now.getTime() - LOCATION_MAX_AGE_MS)),
        gt(mtaDriversTable.locationUpdatedAt, new Date(now.getTime() - LOCATION_MAX_AGE_MS)),
        eq(mtaTripsTable.status, "offered"),
        eq(mtaTripsTable.assignedDriverId, identity.externalDriverId),
        gt(mtaDriversTable.offerExpiresAt, now),
      ),
    )
    .limit(1);

  const payoutCents = offer?.fareCents === null || offer?.fareCents === undefined
    ? null
    : calculatePaymentBreakdown(
        offer.fareCents,
        offer.copayCents,
        offer.commissionRateBps ?? await getCommissionRateBps(),
      ).driverPayoutCents;

  res.json({
    offers: offer ? [{
      offerId: String(offer.tripId),
      tripId: offer.tripId,
      pickup: {
        address: offer.pickupAddress,
        lat: Number(offer.pickupLat),
        lng: Number(offer.pickupLng),
      },
      dropoff: {
        address: offer.dropoffAddress,
        lat: Number(offer.dropoffLat),
        lng: Number(offer.dropoffLng),
      },
      scheduledTime: offer.scheduledTime?.toISOString() ?? null,
      expiresAt: offer.offerExpiresAt?.toISOString() ?? now.toISOString(),
      currency: offer.currency,
      priceCents: offer.fareCents,
      driverPayoutCents: payoutCents,
      partner: offer.partner,
    }] : [],
  });
});

const tripIdFromRequest = (req: Parameters<RequestHandler>[0]): number | null => {
  const raw = Array.isArray(req.params.tripId) ? req.params.tripId[0] : req.params.tripId;
  const tripId = Number(raw);
  return Number.isSafeInteger(tripId) && tripId > 0 ? tripId : null;
};

router.post("/mta/driver-app/offers/:tripId/accept", async (req, res): Promise<void> => {
  const tripId = tripIdFromRequest(req);
  if (tripId === null) {
    res.status(400).json({ error: "Invalid trip id" });
    return;
  }
  const identity = identityFromResponse(res);
  const now = new Date();
  const [driver] = await db
    .select()
    .from(mtaDriversTable)
    .where(eq(mtaDriversTable.externalDriverId, identity.externalDriverId))
    .limit(1);
  if (!driver?.mtaConsentAccepted) {
    res.status(403).json({ error: "MTA consent is required to accept offers" });
    return;
  }
  const [currentTrip] = await db
    .select()
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.id, tripId))
    .limit(1);
  if (
    currentTrip?.status === "booked"
    && currentTrip.assignedDriverId === identity.externalDriverId
    && driver.activeTripId === tripId
  ) {
    const partnerConfirmationStatus = currentTrip.partnerConfirmationStatus
      ?? (requiresPartnerConfirmation(currentTrip) ? "pending" : "not_applicable");
    res.json({
      accepted: true,
      tripId,
      partnerConfirmationStatus,
      // Keep the original Flutter response key while clients migrate to the
      // canonical partnerConfirmationStatus name.
      partnerConfirmation: partnerConfirmationStatus,
      partnerConfirmationAttemptedAt:
        currentTrip.partnerConfirmationAttemptedAt?.toISOString() ?? null,
      partnerConfirmationError: currentTrip.partnerConfirmationError,
    });
    return;
  }
  if (!currentTrip) {
    res.status(404).json({ error: "Offer not found" });
    return;
  }
  // Existing accepted-trip idempotency above remains usable at the limit.
  if (!(await dutyAllowsRoute(res, identity.externalDriverId))) return;
  if (
    !driver.coreDocsReady
    || !driver.coreDocsUpdatedAt
    || now.getTime() - driver.coreDocsUpdatedAt.getTime() > LOCATION_MAX_AGE_MS
    || !driver.locationUpdatedAt
    || now.getTime() - driver.locationUpdatedAt.getTime() > LOCATION_MAX_AGE_MS
  ) {
    res.status(403).json({ error: "Current Core document readiness and a fresh location are required" });
    return;
  }
  if (
    currentTrip.status !== "offered"
    || currentTrip.assignedDriverId !== identity.externalDriverId
    || driver.activeOfferTripId !== tripId
    || !driver.offerExpiresAt
    || driver.offerExpiresAt <= now
  ) {
    res.status(409).json({ error: "This offer is no longer owned by this driver or has expired" });
    return;
  }

  let bookedTrip;
  try {
    bookedTrip = await db.transaction(async (tx) => {
      const [updatedTrip] = await tx
        .update(mtaTripsTable)
        .set({
          status: "booked",
          partnerConfirmationStatus: requiresPartnerConfirmation(currentTrip)
            ? "pending"
            : "not_applicable",
          partnerConfirmationAttemptedAt: requiresPartnerConfirmation(currentTrip)
            ? now
            : null,
          partnerConfirmationError: requiresPartnerConfirmation(currentTrip)
            ? "outcome_unknown"
            : null,
        })
        .where(
          and(
            eq(mtaTripsTable.id, tripId),
            eq(mtaTripsTable.status, "offered"),
            eq(mtaTripsTable.assignedDriverId, identity.externalDriverId),
          ),
        )
        .returning();
      if (!updatedTrip) throw new Error("DRIVER_APP_OFFER_CONFLICT");

      const [updatedDriver] = await tx
        .update(mtaDriversTable)
        .set({
          isAvailable: false,
          activeOfferTripId: null,
          offerExpiresAt: null,
          activeTripId: tripId,
        })
        .where(
          and(
            eq(mtaDriversTable.id, driver.id),
            eq(mtaDriversTable.mtaConsentAccepted, true),
            eq(mtaDriversTable.isOnline, true),
            eq(mtaDriversTable.coreDocsReady, true),
            gt(mtaDriversTable.coreDocsUpdatedAt, new Date(now.getTime() - LOCATION_MAX_AGE_MS)),
            gt(mtaDriversTable.locationUpdatedAt, new Date(now.getTime() - LOCATION_MAX_AGE_MS)),
            eq(mtaDriversTable.activeOfferTripId, tripId),
            isNull(mtaDriversTable.activeTripId),
            gt(mtaDriversTable.offerExpiresAt, now),
          ),
        )
        .returning({ id: mtaDriversTable.id });
      if (!updatedDriver) throw new Error("DRIVER_APP_OFFER_CONFLICT");
      return updatedTrip;
    });
  } catch (err) {
    if (err instanceof Error && err.message === "DRIVER_APP_OFFER_CONFLICT") {
      res.status(409).json({ error: "The offer changed before it could be accepted" });
      return;
    }
    throw err;
  }

  createPendingCommission(
    tripId,
    currentTrip.brokerTripId,
    currentTrip.broker,
    identity.externalDriverId,
  ).catch((err) => req.log.error({ tripId, err }, "Driver-app commission creation failed"));
  notifyBroker(bookedTrip, "booked").catch((err) =>
    req.log.error({ tripId, err }, "Driver-app broker notification failed"),
  );
  let partnerConfirmationStatus: "confirmed" | "failed" | "pending" | "not_applicable" =
    "not_applicable";
  let partnerConfirmationError: string | null = null;
  if (currentTrip.broker === "triplink" && currentTrip.brokerTripId.trim()) {
    try {
      const result = await bookTripOnTripLink(currentTrip.brokerTripId, identity.externalDriverId);
      if (result.ok) {
        partnerConfirmationStatus = "confirmed";
      } else if (result.grpcStatus !== null && isDefinitiveTripLinkRejection(result.grpcStatus)) {
        partnerConfirmationStatus = "failed";
        partnerConfirmationError = "partner_rejected";
      } else {
        partnerConfirmationStatus = "pending";
        partnerConfirmationError = "outcome_unknown";
      }
      if (!result.ok) {
        req.log.error(
          { tripId, grpcStatus: result.grpcStatus, method: result.method },
          "Driver-app TripLink partner confirmation was not confirmed",
        );
      }
    } catch (err) {
      partnerConfirmationStatus = "pending";
      partnerConfirmationError = "outcome_unknown";
      req.log.error({ tripId, err }, "Driver-app TripLink partner confirmation outcome is unknown");
    }
  } else if (currentTrip.broker === "myle" && currentTrip.brokerTripId.trim()) {
    try {
      const result = await myleAcceptRide(currentTrip.brokerTripId);
      if (result.ok) {
        partnerConfirmationStatus = "confirmed";
      } else if (isUncertainMyleResult(result.status)) {
        partnerConfirmationStatus = "pending";
        partnerConfirmationError = "outcome_unknown";
      } else {
        partnerConfirmationStatus = "failed";
        partnerConfirmationError = "partner_rejected";
      }
      if (!result.ok) {
        req.log.error(
          { tripId, partnerHttpStatus: result.status },
          "Driver-app MyLe partner confirmation was not confirmed",
        );
      }
    } catch (err) {
      partnerConfirmationStatus = "pending";
      partnerConfirmationError = "outcome_unknown";
      req.log.error({ tripId, err }, "Driver-app MyLe partner confirmation outcome is unknown");
    }
  }

  if (requiresPartnerConfirmation(currentTrip)) {
    let resultWasPersisted = false;
    try {
      const [updatedTrip] = await db
        .update(mtaTripsTable)
        .set({
          partnerConfirmationStatus,
          partnerConfirmationError,
        })
        .where(
          and(
            eq(mtaTripsTable.id, tripId),
            eq(mtaTripsTable.status, "booked"),
            eq(mtaTripsTable.assignedDriverId, identity.externalDriverId),
          ),
        )
        .returning({ id: mtaTripsTable.id });
      resultWasPersisted = Boolean(updatedTrip);
    } catch (err) {
      req.log.error({ tripId, err }, "Driver-app partner confirmation result could not be persisted");
    }
    if (!resultWasPersisted) {
      // The row remains pending from the acceptance transaction. A retry
      // returns that persisted state without issuing another non-idempotent
      // partner request or claiming a confirmation we could not store.
      partnerConfirmationStatus = "pending";
      partnerConfirmationError = "outcome_unknown";
    }
  }

  res.json({
    accepted: true,
    tripId,
    partnerConfirmationStatus,
    partnerConfirmation: partnerConfirmationStatus,
    partnerConfirmationAttemptedAt: requiresPartnerConfirmation(currentTrip)
      ? now.toISOString()
      : null,
    partnerConfirmationError,
  });
});

router.post("/mta/driver-app/offers/:tripId/reject", async (req, res): Promise<void> => {
  const tripId = tripIdFromRequest(req);
  if (tripId === null) {
    res.status(400).json({ error: "Invalid trip id" });
    return;
  }
  const identity = identityFromResponse(res);
  const now = new Date();
  const [driver] = await db
    .select()
    .from(mtaDriversTable)
    .where(eq(mtaDriversTable.externalDriverId, identity.externalDriverId))
    .limit(1);
  if (!driver?.mtaConsentAccepted) {
    res.status(403).json({ error: "MTA consent is required to reject offers" });
    return;
  }
  const [trip] = await db
    .select()
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.id, tripId))
    .limit(1);
  if (!trip) {
    res.status(404).json({ error: "Offer not found" });
    return;
  }
  if (trip.rejectedDriverIds.includes(identity.externalDriverId)) {
    res.json({ rejected: true, tripId });
    return;
  }
  if (
    !driver.coreDocsReady
    || !driver.coreDocsUpdatedAt
    || now.getTime() - driver.coreDocsUpdatedAt.getTime() > LOCATION_MAX_AGE_MS
    || !driver.locationUpdatedAt
    || now.getTime() - driver.locationUpdatedAt.getTime() > LOCATION_MAX_AGE_MS
  ) {
    res.status(403).json({ error: "Current Core document readiness and a fresh location are required" });
    return;
  }
  if (
    trip.status !== "offered"
    || trip.assignedDriverId !== identity.externalDriverId
    || driver.activeOfferTripId !== tripId
    || !driver.offerExpiresAt
    || driver.offerExpiresAt <= now
  ) {
    res.status(409).json({ error: "This offer is no longer owned by this driver or has expired" });
    return;
  }

  try {
    await db.transaction(async (tx) => {
      const [updatedTrip] = await tx
        .update(mtaTripsTable)
        .set({
          status: "pending_match",
          assignedDriverId: null,
          assignedDriverName: null,
          assignedDriverVehicle: null,
          rejectedDriverIds: sql`array_append(${mtaTripsTable.rejectedDriverIds}, ${identity.externalDriverId})`,
        })
        .where(
          and(
            eq(mtaTripsTable.id, tripId),
            eq(mtaTripsTable.status, "offered"),
            eq(mtaTripsTable.assignedDriverId, identity.externalDriverId),
          ),
        )
        .returning({ id: mtaTripsTable.id });
      if (!updatedTrip) throw new Error("DRIVER_APP_OFFER_CONFLICT");

      const [releasedDriver] = await tx
        .update(mtaDriversTable)
        .set({
          isAvailable: driver.isOnline,
          activeOfferTripId: null,
          offerExpiresAt: null,
        })
        .where(
          and(
            eq(mtaDriversTable.id, driver.id),
            eq(mtaDriversTable.mtaConsentAccepted, true),
            eq(mtaDriversTable.coreDocsReady, true),
            gt(mtaDriversTable.coreDocsUpdatedAt, new Date(now.getTime() - LOCATION_MAX_AGE_MS)),
            gt(mtaDriversTable.locationUpdatedAt, new Date(now.getTime() - LOCATION_MAX_AGE_MS)),
            eq(mtaDriversTable.activeOfferTripId, tripId),
            isNull(mtaDriversTable.activeTripId),
            gt(mtaDriversTable.offerExpiresAt, now),
          ),
        )
        .returning({ id: mtaDriversTable.id });
      if (!releasedDriver) throw new Error("DRIVER_APP_OFFER_CONFLICT");
    });
  } catch (err) {
    if (err instanceof Error && err.message === "DRIVER_APP_OFFER_CONFLICT") {
      const [latestTrip] = await db
        .select({ rejectedDriverIds: mtaTripsTable.rejectedDriverIds })
        .from(mtaTripsTable)
        .where(eq(mtaTripsTable.id, tripId))
        .limit(1);
      if (latestTrip?.rejectedDriverIds.includes(identity.externalDriverId)) {
        res.json({ rejected: true, tripId });
        return;
      }
      res.status(409).json({ error: "The offer changed before it could be rejected" });
      return;
    }
    throw err;
  }

  startMatchingFlow(tripId).catch((err) =>
    req.log.error({ tripId, driverId: driver.id, err }, "Driver-app rejection rematch failed"),
  );
  res.json({ rejected: true, tripId });
});

export default router;