/**
 * MTA Trip Routes
 * GET    /mta/trips
 * GET    /mta/trips/:id
 * PATCH  /mta/trips/:id/status
 * POST   /mta/trips/:id/assign
 * POST   /mta/trips/:id/rematch
 */

import { Router, type IRouter } from "express";
import { eq, and, sql, asc, or, isNull, gt, getTableColumns } from "drizzle-orm";
import {
  db,
  mtaTripsTable,
  mtaDriversTable,
  mtaCommissionsTable,
} from "@workspace/db";
import {
  UpdateMtaTripStatusBody,
  AssignDriverToTripBody,
} from "@workspace/api-zod";
import { notifyBroker } from "../../services/mta/brokerNotifier.js";
import { dutyAllowsRoute } from "../../services/mta/drivingTime.js";
import {
  createPendingCommission,
  autoCalculateOnTripComplete,
} from "../../services/mta/commissionService.js";
import {
  calculatePaymentBreakdown,
  getCommissionRateBps,
} from "../../services/mta/paymentBreakdown.js";
import { getFinanceRole, requireFinanceEditor } from "../../middleware/financeAccess.js";
import { startMatchingFlow } from "../../services/mta/matchingEngine.js";
import { bookTripOnTripLink } from "../../services/mta/triplinkBooking.js";
import { acceptRide as myleAcceptRide } from "../../services/mta/myleClient.js";
import { canReadBrokerPayload, hideBrokerPayload } from "../../services/mta/brokerPayloadAccess.js";

const router: IRouter = Router();
const { brokerData: _brokerData, ...tripListColumns } = getTableColumns(mtaTripsTable);
router.use((req, res, next) => {
  const json = res.json.bind(res);
  const allowed = canReadBrokerPayload(getFinanceRole(req), req.method, req.path);
  res.json = (body) => json(hideBrokerPayload(body, allowed));
  next();
});
const TLC_DISPATCHING_BASE_NUMBER = "B03669";
const TLC_TIME_ZONE = "America/New_York";
const TLC_CSV_HEADER = [
  "dispatching_base_number",
  "pickup_date",
  "pickup_time",
  "TLC_drivers_license_number",
  "license_plate",
  "affiliated_base_number",
  "pickup_location_type",
  "pickup_location_name",
  "pickup_longitude",
  "pickup_latitude",
  "dropoff_date",
  "dropoff_time",
  "dropoff_location_type",
  "dropoff_location_name",
  "dropoff_longitude",
  "dropoff_latitude",
  "congestion_zone_flag",
  "shared_request_flag",
  "shared_match_flag",
  "access_a_ride_flag",
  "WAV_request_flag",
  "request_date",
  "request_time",
  "originating_base_number",
  "on_scene_date",
  "on_scene_time",
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function nycDateTime(value: Date | null): { date: string; time: string; compactDate: string } {
  if (!value || Number.isNaN(value.getTime())) {
    return { date: "", time: "", compactDate: "" };
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TLC_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(value).reduce<Record<string, string>>((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});

  const year = parts["year"] ?? "";
  const month = parts["month"] ?? "";
  const day = parts["day"] ?? "";
  const hour = String(Number(parts["hour"] ?? "0"));
  const minute = parts["minute"] ?? "00";
  const second = parts["second"] ?? "00";

  return {
    date: year && month && day ? `${month}-${day}-${year}` : "",
    time: `${hour}:${minute}:${second}`,
    compactDate: year && month && day ? `${year}${month}${day}` : "",
  };
}

function coordinate(value: string): string {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed.toFixed(5) : "";
}

function isAccessARide(insuranceType: string): boolean {
  return /\b(access[\s-]?a[\s-]?ride|aar)\b/i.test(insuranceType);
}

/**
 * Free a driver when a trip ends (completed or cancelled).
 * Called fire-and-forget so it never blocks a response.
 */
async function releaseDriver(tripId: number, assignedDriverId: string | null, log: import("pino").Logger) {
  if (!assignedDriverId) return;

  try {
    const affected = await db
      .update(mtaDriversTable)
      .set({
        isAvailable: true,
        activeOfferTripId: null,
        offerExpiresAt: null,
        activeTripId: null,
      })
      .where(
        and(
          eq(mtaDriversTable.externalDriverId, assignedDriverId),
          or(
            eq(mtaDriversTable.activeOfferTripId, tripId),
            eq(mtaDriversTable.activeTripId, tripId),
          ),
        ),
      )
      .returning({ id: mtaDriversTable.id });

    if (affected.length > 0) {
      log.info(
        { tripId, assignedDriverId, driverId: affected[0]!.id },
        "MTA trips: driver released → isAvailable=true",
      );
    }
  } catch (err) {
    log.error({ tripId, assignedDriverId, err }, "MTA trips: failed to release driver");
  }
}

/**
 * Confirm a trip on the broker's platform after a dispatcher assigns a driver.
 * Runs async — never blocks the HTTP response.
 */
async function confirmOnBroker(
  trip: { id: number; broker: string; brokerTripId: string },
  driverExternalId: string | undefined,
  log: import("pino").Logger,
) {
  let partnerConfirmationStatus: "confirmed" | "failed" | "pending" | "not_applicable" =
    "not_applicable";
  let partnerConfirmationError: string | null = null;
  if (trip.broker === "triplink") {
    try {
      const result = await bookTripOnTripLink(trip.brokerTripId, driverExternalId);
      if (result.ok) {
        partnerConfirmationStatus = "confirmed";
        log.info({ tripId: trip.id, method: result.method }, "MTA trips: TripLink auto-book ✓");
      } else if (result.grpcStatus !== null && [3, 5, 7, 9, 11, 12, 16].includes(result.grpcStatus)) {
        partnerConfirmationStatus = "failed";
        partnerConfirmationError = "partner_rejected";
      } else {
        partnerConfirmationStatus = "pending";
        partnerConfirmationError = "outcome_unknown";
      }
      if (!result.ok) {
        log.warn(
          { tripId: trip.id, error: result.error, grpcStatus: result.grpcStatus },
          "MTA trips: TripLink confirmation is not confirmed",
        );
      }
    } catch (err) {
      partnerConfirmationStatus = "pending";
      partnerConfirmationError = "outcome_unknown";
      log.error({ tripId: trip.id, err }, "MTA trips: TripLink confirmation outcome is unknown");
    }
  } else if (trip.broker === "myle") {
    try {
      const result = await myleAcceptRide(trip.brokerTripId);
      if (result.ok) {
        partnerConfirmationStatus = "confirmed";
        log.info({ tripId: trip.id }, "MTA trips: MyLe ride accepted ✓");
      } else if (
        result.status === undefined
        || result.status === 0
        || result.status === 408
        || result.status === 409
        || result.status === 425
        || result.status >= 500
      ) {
        partnerConfirmationStatus = "pending";
        partnerConfirmationError = "outcome_unknown";
      } else {
        partnerConfirmationStatus = "failed";
        partnerConfirmationError = "partner_rejected";
      }
      if (!result.ok) {
        log.warn(
          { tripId: trip.id, partnerHttpStatus: result.status },
          "MTA trips: MyLe confirmation is not confirmed",
        );
      }
    } catch (err) {
      partnerConfirmationStatus = "pending";
      partnerConfirmationError = "outcome_unknown";
      log.error({ tripId: trip.id, err }, "MTA trips: MyLe confirmation outcome is unknown");
    }
  }
  try {
    const [updated] = await db
      .update(mtaTripsTable)
      .set({ partnerConfirmationStatus, partnerConfirmationError })
      .where(
        and(
          eq(mtaTripsTable.id, trip.id),
          eq(mtaTripsTable.status, "booked"),
        ),
      )
      .returning({ id: mtaTripsTable.id });
    if (!updated) {
      log.error({ tripId: trip.id }, "MTA trips: broker confirmation result was not persisted");
    }
  } catch (err) {
    log.error({ tripId: trip.id, err }, "MTA trips: broker confirmation result was not persisted");
  }
  // Sentry: webhook-only, no accept call needed.
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// GET /mta/trips
router.get("/mta/trips", async (req, res): Promise<void> => {
  const { status, broker, limit = "200", offset = "0", upcoming } = req.query as Record<string, string>;

  const conditions = [];
  if (status) conditions.push(eq(mtaTripsTable.status, status as never));
  if (broker) conditions.push(eq(mtaTripsTable.broker, broker));
  // When fetching pending_match trips, default to only upcoming/recent ones (not stale past trips)
  if (upcoming !== "false" && status === "pending_match") {
    conditions.push(sql`${mtaTripsTable.scheduledTime} >= NOW() - INTERVAL '2 hours'`);
  }

  const trips = await db
    .select(tripListColumns)
    .from(mtaTripsTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .limit(parseInt(limit, 10))
    .offset(parseInt(offset, 10))
    .orderBy(asc(mtaTripsTable.scheduledTime));

  const isDispatcher = getFinanceRole(req) === "dispatcher";
  res.json(isDispatcher ? trips.map((trip) => ({ ...trip, copayCents: null })) : trips);
});

// GET /mta/trips/tlc-export — official TLC For-Hire Vehicle Trip Record CSV.
// Must remain before /:id so Express does not treat "tlc-export" as an ID.
router.get("/mta/trips/tlc-export", async (req, res): Promise<void> => {
  const records = await db
    .select({
      trip: mtaTripsTable,
      tlcLicenseNumber: mtaDriversTable.tlcLicenseNumber,
      licensePlate: mtaDriversTable.licensePlate,
    })
    .from(mtaTripsTable)
    .leftJoin(
      mtaDriversTable,
      eq(mtaTripsTable.assignedDriverId, mtaDriversTable.externalDriverId),
    )
    .where(eq(mtaTripsTable.status, "trip_completed"))
    .orderBy(asc(mtaTripsTable.scheduledTime));

  if (records.length === 0) {
    res.status(404).json({ error: "No completed trips are available for TLC export" });
    return;
  }

  const rows = records.map(({ trip, tlcLicenseNumber, licensePlate }) => {
    const pickup = nycDateTime(trip.scheduledTime);
    const requested = nycDateTime(trip.createdAt);
    const accessARide = isAccessARide(trip.insuranceType) ? "Y" : "N";

    return [
      TLC_DISPATCHING_BASE_NUMBER,
      pickup.date,
      pickup.time,
      tlcLicenseNumber ?? "",
      licensePlate ?? "",
      TLC_DISPATCHING_BASE_NUMBER,
      "Exact Address",
      trip.pickupAddress,
      coordinate(trip.pickupLng),
      coordinate(trip.pickupLat),
      pickup.date,
      pickup.time,
      "Exact Address",
      trip.dropoffAddress,
      coordinate(trip.dropoffLng),
      coordinate(trip.dropoffLat),
      "",
      "N",
      "N",
      accessARide,
      "N",
      requested.date,
      requested.time,
      TLC_DISPATCHING_BASE_NUMBER,
      "",
      "",
    ].map(csvCell).join(",");
  });

  const exportDates = records
    .map(({ trip }) => nycDateTime(trip.scheduledTime ?? trip.createdAt).compactDate)
    .filter(Boolean)
    .sort();
  const firstDate = exportDates[0] ?? "";
  const lastDate = exportDates.at(-1) ?? "";
  const fallbackDate = nycDateTime(new Date()).compactDate;
  const filename = `${TLC_DISPATCHING_BASE_NUMBER}_${firstDate || fallbackDate}-${lastDate || fallbackDate}.csv`;

  res.set({
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Content-Type": "text/csv; charset=utf-8",
  });
  res.send([TLC_CSV_HEADER.join(","), ...rows].join("\r\n"));
});

// GET /mta/trips/:id
router.get("/mta/trips/:id", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid trip id" });
    return;
  }

  const [trip] = await db
    .select()
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.id, id));

  if (!trip) {
    res.status(404).json({ error: "Trip not found" });
    return;
  }

  res.json(getFinanceRole(req) === "dispatcher" ? { ...trip, copayCents: null } : trip);
});

// GET /mta/trips/:id/payment-breakdown
router.get("/mta/trips/:id/payment-breakdown", async (req, res): Promise<void> => {
  const id = Number(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid trip id" });
    return;
  }

  const [row] = await db
    .select({ trip: mtaTripsTable, commission: mtaCommissionsTable })
    .from(mtaTripsTable)
    .leftJoin(mtaCommissionsTable, eq(mtaCommissionsTable.mtaTripId, mtaTripsTable.id))
    .where(eq(mtaTripsTable.id, id))
    .limit(1);

  if (!row) {
    res.status(404).json({ error: "Trip not found" });
    return;
  }

  const copayCents = row.trip.copayCents ?? 0;
  const commissionRateBps = row.commission?.commissionRateBps ?? await getCommissionRateBps();
  const isDispatcher = getFinanceRole(req) === "dispatcher";
  const breakdown = calculatePaymentBreakdown(
    row.trip.fareCents,
    copayCents,
    commissionRateBps,
  );
  res.json({
    tripId: row.trip.id,
    brokerTripId: row.trip.brokerTripId,
    broker: row.trip.broker,
    ...breakdown,
    copayCents: isDispatcher ? null : breakdown.copayCents,
    commissionRateBps: isDispatcher ? null : breakdown.commissionRateBps,
    commissionCents: isDispatcher ? null : breakdown.commissionCents,
    driverPayoutCents: isDispatcher ? null : breakdown.driverPayoutCents,
  });
});

// PATCH /mta/trips/:id/payment — rate and copay can be overridden per MTA order.
router.patch(
  "/mta/trips/:id/payment",
  requireFinanceEditor,
  async (req, res): Promise<void> => {
    const id = Number(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id);
    const rateCents = req.body?.rate_cents;
    const copayCents = req.body?.copay_cents;
    const isValidAmount = (value: unknown) =>
      value === undefined || (
        typeof value === "number"
        && Number.isInteger(value)
        && value >= 0
      );

    if (
      !Number.isInteger(id)
      || !isValidAmount(rateCents)
      || !isValidAmount(copayCents)
      || (rateCents === undefined && copayCents === undefined)
    ) {
      res.status(400).json({ error: "Provide a non-negative integer rate_cents or copay_cents" });
      return;
    }

    const [existing] = await db
      .select()
      .from(mtaTripsTable)
      .where(eq(mtaTripsTable.id, id));
    if (!existing) {
      res.status(404).json({ error: "Trip not found" });
      return;
    }

    const [commission] = await db
      .select()
      .from(mtaCommissionsTable)
      .where(eq(mtaCommissionsTable.mtaTripId, id))
      .limit(1);
    if (commission?.status === "paid") {
      res.status(409).json({ error: "A paid commission cannot be changed" });
      return;
    }

    const [updated] = await db
      .update(mtaTripsTable)
      .set({
        ...(rateCents === undefined ? {} : { fareCents: rateCents }),
        ...(copayCents === undefined ? {} : { copayCents }),
      })
      .where(eq(mtaTripsTable.id, id))
      .returning();

    if (commission?.status === "calculated") {
      const resolvedCopay = updated.copayCents ?? 0;
      const breakdown = calculatePaymentBreakdown(
        updated.fareCents,
        resolvedCopay,
        commission.commissionRateBps,
      );
      await db
        .update(mtaCommissionsTable)
        .set({
          totalFareCents: breakdown.totalFareCents,
          commissionAmountCents: breakdown.commissionCents,
        })
        .where(eq(mtaCommissionsTable.id, commission.id));
    }

    res.json(updated);
  },
);

// PATCH /mta/trips/:id/status
router.patch("/mta/trips/:id/status", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid trip id" });
    return;
  }

  const parsed = UpdateMtaTripStatusBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [existing] = await db
    .select()
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.id, id));

  if (!existing) {
    res.status(404).json({ error: "Trip not found" });
    return;
  }

  const { status, driver_id: driverId } = parsed.data;
  let updated;

  if (status === "booked") {
    if (
      existing.status !== "offered"
      || typeof driverId !== "number"
      || !Number.isInteger(driverId)
    ) {
      res.status(409).json({
        error: "An offered trip can only be accepted by its reserved driver",
      });
      return;
    }

    const [dutyDriver] = await db.select({ externalDriverId: mtaDriversTable.externalDriverId })
      .from(mtaDriversTable).where(eq(mtaDriversTable.id, driverId)).limit(1);
    if (!dutyDriver || !(await dutyAllowsRoute(res, dutyDriver.externalDriverId))) {
      if (!dutyDriver) res.status(404).json({ error: "Driver not found" });
      return;
    }
    const acceptanceTime = new Date();
    const [offeredDriver] = await db
      .select({
        id: mtaDriversTable.id,
        externalDriverId: mtaDriversTable.externalDriverId,
      })
      .from(mtaDriversTable)
      .where(
        and(
          eq(mtaDriversTable.id, driverId),
          eq(mtaDriversTable.activeOfferTripId, id),
          isNull(mtaDriversTable.activeTripId),
          gt(mtaDriversTable.offerExpiresAt, acceptanceTime),
        ),
      );

    if (!offeredDriver || offeredDriver.externalDriverId !== existing.assignedDriverId) {
      res.status(409).json({
        error: "This driver no longer has an active offer for the trip",
      });
      return;
    }

    updated = await db.transaction(async (tx) => {
      const [bookedTrip] = await tx
        .update(mtaTripsTable)
        .set({ status: "booked" })
        .where(
          and(
            eq(mtaTripsTable.id, id),
            eq(mtaTripsTable.status, "offered"),
            eq(mtaTripsTable.assignedDriverId, offeredDriver.externalDriverId),
          ),
        )
        .returning();
      if (!bookedTrip) return undefined;

      const [bookedDriver] = await tx
        .update(mtaDriversTable)
        .set({
          isAvailable: false,
          activeOfferTripId: null,
          offerExpiresAt: null,
          activeTripId: id,
        })
        .where(
          and(
            eq(mtaDriversTable.id, offeredDriver.id),
            eq(mtaDriversTable.activeOfferTripId, id),
            isNull(mtaDriversTable.activeTripId),
            gt(mtaDriversTable.offerExpiresAt, acceptanceTime),
          ),
        )
        .returning({ id: mtaDriversTable.id });
      if (!bookedDriver) {
        throw new Error("Driver offer was lost while accepting the trip");
      }

      return bookedTrip;
    });

    if (!updated) {
      res.status(409).json({
        error: "The trip changed before this offer could be accepted",
      });
      return;
    }
  } else {
    const releasesDriver = status === "trip_completed" || status === "cancelled";
    updated = await db.transaction(async (tx) => {
      const [changedTrip] = await tx
        .update(mtaTripsTable)
        .set({ status: status as never })
        .where(
          and(
            eq(mtaTripsTable.id, id),
            eq(mtaTripsTable.status, existing.status),
          ),
        )
        .returning();
      if (!changedTrip) return undefined;

      if (releasesDriver && existing.assignedDriverId) {
        await tx
          .update(mtaDriversTable)
          .set({
            isAvailable: true,
            activeOfferTripId: null,
            offerExpiresAt: null,
            activeTripId: null,
          })
          .where(
            and(
              eq(mtaDriversTable.externalDriverId, existing.assignedDriverId),
              or(
                eq(mtaDriversTable.activeOfferTripId, id),
                eq(mtaDriversTable.activeTripId, id),
              ),
            ),
          );
      }

      return changedTrip;
    });

    if (!updated) {
      res.status(409).json({ error: "Trip status changed; refresh and try again" });
      return;
    }
  }

  req.log.info(
    { tripId: id, oldStatus: existing.status, newStatus: status },
    "MTA trips: status updated",
  );

  // Side effects based on new status
  if (status === "trip_completed") {
    if (existing.assignedDriverId) {
      autoCalculateOnTripComplete(id).catch((err) =>
        req.log.error({ tripId: id, err }, "Commission calculation failed"),
      );
    }
    notifyBroker(updated, "trip_completed").catch(() => {});

  } else if (status === "cancelled") {
    notifyBroker(updated, "cancelled").catch(() => {});

  } else if (status === "driver_arrived") {
    notifyBroker(updated, "driver_arrived").catch(() => {});

  } else if (status === "trip_started") {
    notifyBroker(updated, "trip_started").catch(() => {});

  } else if (status === "booked" && existing.assignedDriverId) {
    createPendingCommission(
      id,
      existing.brokerTripId,
      existing.broker,
      existing.assignedDriverId,
    ).catch(() => {});
    notifyBroker(updated, "booked").catch(() => {});
  }

  res.json(updated);
});

// POST /mta/trips/:id/assign — manually assign a driver
router.post("/mta/trips/:id/assign", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid trip id" });
    return;
  }

  const parsed = AssignDriverToTripBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [trip] = await db
    .select()
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.id, id));

  if (!trip) {
    res.status(404).json({ error: "Trip not found" });
    return;
  }
  if (!["pending_match", "offered"].includes(trip.status)) {
    res.status(409).json({
      error: `Cannot assign a driver to a trip with status '${trip.status}'`,
    });
    return;
  }

  const [driver] = await db
    .select()
    .from(mtaDriversTable)
    .where(eq(mtaDriversTable.id, parsed.data.driver_id));

  if (!driver) {
    res.status(404).json({ error: "Driver not found" });
    return;
  }

  const expectedAssignment = trip.assignedDriverId
    ? eq(mtaTripsTable.assignedDriverId, trip.assignedDriverId)
    : isNull(mtaTripsTable.assignedDriverId);

  // Keep the trip, target driver, and any previous offer in one transaction.
  // The initial no-op update locks the trip first, matching the lock order used
  // by acceptance and rematch so concurrent dispatch actions cannot deadlock.
  const assignment = await db.transaction(async (tx) => {
    const [lockedTrip] = await tx
      .update(mtaTripsTable)
      .set({ updatedAt: new Date() })
      .where(
        and(
          eq(mtaTripsTable.id, id),
          eq(mtaTripsTable.status, trip.status),
          expectedAssignment,
        ),
      )
      .returning({ id: mtaTripsTable.id });
    if (!lockedTrip) return { kind: "trip_changed" as const };

    const [claimedDriver] = await tx
      .update(mtaDriversTable)
      .set({
        isAvailable: false,
        activeOfferTripId: null,
        offerExpiresAt: null,
        activeTripId: trip.id,
      })
      .where(
        and(
          eq(mtaDriversTable.id, driver.id),
          or(
            and(
              eq(mtaDriversTable.activeOfferTripId, trip.id),
              isNull(mtaDriversTable.activeTripId),
            ),
            and(
              eq(mtaDriversTable.isAvailable, true),
              eq(mtaDriversTable.isOnline, true),
              isNull(mtaDriversTable.activeOfferTripId),
              isNull(mtaDriversTable.activeTripId),
            ),
          ),
        ),
      )
      .returning();
    if (!claimedDriver) return { kind: "driver_unavailable" as const };

    const [updated] = await tx
      .update(mtaTripsTable)
      .set({
        status: "booked",
        partnerConfirmationStatus:
          (trip.broker === "triplink" || trip.broker === "myle")
            && trip.brokerTripId.trim().length > 0
            ? "pending"
            : "not_applicable",
        partnerConfirmationAttemptedAt:
          (trip.broker === "triplink" || trip.broker === "myle")
            && trip.brokerTripId.trim().length > 0
            ? new Date()
            : null,
        partnerConfirmationError:
          (trip.broker === "triplink" || trip.broker === "myle")
            && trip.brokerTripId.trim().length > 0
            ? "outcome_unknown"
            : null,
        assignedDriverId: claimedDriver.externalDriverId,
        assignedDriverName: claimedDriver.name,
        assignedDriverVehicle: claimedDriver.vehicle,
        atOrderId: parsed.data.at_order_id ?? null,
        etaMinutes: parsed.data.eta_minutes != null
          ? String(parsed.data.eta_minutes)
          : null,
      })
      .where(
        and(
          eq(mtaTripsTable.id, id),
          eq(mtaTripsTable.status, trip.status),
          expectedAssignment,
        ),
      )
      .returning();
    if (!updated) {
      throw new Error("Trip changed while assigning a reserved driver");
    }

    if (
      trip.assignedDriverId
      && trip.assignedDriverId !== claimedDriver.externalDriverId
    ) {
      await tx
        .update(mtaDriversTable)
        .set({
          isAvailable: true,
          activeOfferTripId: null,
          offerExpiresAt: null,
          activeTripId: null,
        })
        .where(
          and(
            eq(mtaDriversTable.externalDriverId, trip.assignedDriverId),
            or(
              eq(mtaDriversTable.activeOfferTripId, trip.id),
              eq(mtaDriversTable.activeTripId, trip.id),
            ),
          ),
        );
    }

    return { kind: "assigned" as const, updated, claimedDriver };
  });

  if (assignment.kind === "trip_changed") {
    res.status(409).json({ error: "Trip changed; driver assignment was not saved" });
    return;
  }
  if (assignment.kind === "driver_unavailable") {
    res.status(409).json({
      error: "Driver is already assigned or considering another trip",
    });
    return;
  }

  const { updated, claimedDriver } = assignment;

  // Commission + broker webhook notification
  createPendingCommission(
    id,
    trip.brokerTripId,
    trip.broker,
    claimedDriver.externalDriverId,
  ).catch(() => {});

  notifyBroker(updated, "booked").catch(() => {});

  // ── Auto-confirm on the broker's platform ──────────────────────────────────
  // Fire-and-forget: failure never blocks the local booking from succeeding.
  if (trip.brokerTripId) {
    confirmOnBroker(
      { id: trip.id, broker: trip.broker, brokerTripId: trip.brokerTripId },
      claimedDriver.externalDriverId ?? undefined,
      req.log,
    ).catch(() => {});
  }

  req.log.info(
    { tripId: id, driverId: claimedDriver.id, broker: trip.broker },
    "MTA trips: driver manually assigned — broker auto-confirm initiated",
  );

  res.json(updated);
});

// POST /mta/trips/:id/rematch — retry matching for a pending trip
router.post("/mta/trips/:id/rematch", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid trip id" });
    return;
  }

  const [trip] = await db
    .select()
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.id, id));

  if (!trip) {
    res.status(404).json({ error: "Trip not found" });
    return;
  }

  if (!["pending_match", "offered"].includes(trip.status)) {
    res.status(400).json({
      error: `Cannot rematch a trip with status '${trip.status}'`,
    });
    return;
  }

  const expectedAssignment = trip.assignedDriverId
    ? eq(mtaTripsTable.assignedDriverId, trip.assignedDriverId)
    : isNull(mtaTripsTable.assignedDriverId);
  const rematched = await db.transaction(async (tx) => {
    const [requeuedTrip] = await tx
      .update(mtaTripsTable)
      .set({
        status: "pending_match",
        assignedDriverId: null,
        assignedDriverName: null,
        assignedDriverVehicle: null,
        rejectedDriverIds: [],
      })
      .where(
        and(
          eq(mtaTripsTable.id, id),
          eq(mtaTripsTable.status, trip.status),
          expectedAssignment,
        ),
      )
      .returning({ id: mtaTripsTable.id });

    if (!requeuedTrip) return undefined;

    if (trip.assignedDriverId) {
      await tx
        .update(mtaDriversTable)
        .set({
          isAvailable: true,
          activeOfferTripId: null,
          offerExpiresAt: null,
          activeTripId: null,
        })
        .where(
          and(
            eq(mtaDriversTable.externalDriverId, trip.assignedDriverId),
            or(
              eq(mtaDriversTable.activeOfferTripId, id),
              eq(mtaDriversTable.activeTripId, id),
            ),
          ),
        );
    }

    return requeuedTrip;
  });

  if (!rematched) {
    res.status(409).json({ error: "Trip changed; rematch was not started" });
    return;
  }

  startMatchingFlow(id).catch((err) =>
    req.log.error({ tripId: id, err }, "MTA rematch: background flow crashed"),
  );

  res.json({ message: "Rematch initiated", tripId: id });
});

export default router;
