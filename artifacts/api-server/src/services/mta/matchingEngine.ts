/**
 * Driver Matching Engine
 *
 * Finds the nearest available AT driver within a given radius,
 * then offers the trip to them sequentially (closest first).
 * If a driver does not respond within OFFER_TIMEOUT_MS, the next
 * driver in line is tried.
 */

import { db, mtaDriversTable, mtaTripsTable } from "@workspace/db";
import { eq, and, isNotNull, isNull, gt } from "drizzle-orm";
import { haversineDistanceMiles } from "./haversine.js";
import { DEFAULT_MATCH_RADIUS_MILES, isWithinMatchingRadius } from "./matchingPolicy.js";
import { notifyDriverOfTrip } from "./driverNotifier.js";
import { bookTripOnTripLink } from "./triplinkBooking.js";
import { logger } from "../../lib/logger.js";
import { dutyEligible, readCombinedDuty } from "./drivingTime.js";

const OFFER_TIMEOUT_MS = 30_000; // 30 s per driver
const LOCATION_MAX_AGE_MS = 2 * 60_000;

export interface DriverWithDistance {
  id: number;
  externalDriverId: string;
  name: string;
  vehicle: string;
  lat: string | null;
  lng: string | null;
  pushEndpoint: string | null;
  distanceMiles: number;
}

/**
 * Returns available online drivers sorted by distance from (lat, lng),
 * within radiusMiles.
 */
export async function findNearbyDrivers(
  lat: number,
  lng: number,
  radiusMiles: number = DEFAULT_MATCH_RADIUS_MILES,
  excludedExternalDriverIds: string[] = [],
): Promise<DriverWithDistance[]> {
  const locationFreshAfter = new Date(Date.now() - LOCATION_MAX_AGE_MS);
  const drivers = await db
    .select()
    .from(mtaDriversTable)
    .where(
      and(
        eq(mtaDriversTable.isAvailable, true),
        eq(mtaDriversTable.isOnline, true),
        eq(mtaDriversTable.mtaConsentAccepted, true),
        eq(mtaDriversTable.coreDocsReady, true),
        gt(mtaDriversTable.coreDocsUpdatedAt, locationFreshAfter),
        gt(mtaDriversTable.locationUpdatedAt, locationFreshAfter),
        isNull(mtaDriversTable.activeOfferTripId),
        isNull(mtaDriversTable.activeTripId),
        isNotNull(mtaDriversTable.lat),
        isNotNull(mtaDriversTable.lng),
        gt(mtaDriversTable.locationUpdatedAt, locationFreshAfter),
      ),
    );

  const withDistance: DriverWithDistance[] = drivers
    .filter((d) => d.lat !== null && d.lng !== null)
    .filter((d) => !excludedExternalDriverIds.includes(d.externalDriverId))
    .map((d) => ({
      id: d.id,
      externalDriverId: d.externalDriverId,
      name: d.name,
      vehicle: d.vehicle,
      lat: d.lat,
      lng: d.lng,
      pushEndpoint: d.pushEndpoint,
      distanceMiles: haversineDistanceMiles(
        lat,
        lng,
        parseFloat(d.lat!),
        parseFloat(d.lng!),
      ),
    }))
    .filter((d) => isWithinMatchingRadius(d.distanceMiles, radiusMiles))
    .sort((a, b) => a.distanceMiles - b.distanceMiles);

  return dutyEligible(withDistance);
}

async function reserveDriverForOffer(driverId: number, tripId: number): Promise<boolean> {
  const [identity] = await db.select({ externalDriverId: mtaDriversTable.externalDriverId })
    .from(mtaDriversTable).where(eq(mtaDriversTable.id, driverId)).limit(1);
  if (!identity) return false;
  try { if ((await readCombinedDuty(identity.externalDriverId)).blocked) return false; }
  catch { return false; }
  const [reserved] = await db
    .update(mtaDriversTable)
    .set({
      isAvailable: false,
      activeOfferTripId: tripId,
      offerExpiresAt: new Date(Date.now() + OFFER_TIMEOUT_MS),
    })
    .where(
      and(
        eq(mtaDriversTable.id, driverId),
        eq(mtaDriversTable.isAvailable, true),
        eq(mtaDriversTable.isOnline, true),
        eq(mtaDriversTable.mtaConsentAccepted, true),
        eq(mtaDriversTable.coreDocsReady, true),
        gt(mtaDriversTable.coreDocsUpdatedAt, new Date(Date.now() - LOCATION_MAX_AGE_MS)),
        gt(mtaDriversTable.locationUpdatedAt, new Date(Date.now() - LOCATION_MAX_AGE_MS)),
        isNull(mtaDriversTable.activeOfferTripId),
        isNull(mtaDriversTable.activeTripId),
      ),
    )
    .returning({ id: mtaDriversTable.id });

  return Boolean(reserved);
}

async function releaseDriverOffer(driverId: number, tripId: number): Promise<void> {
  const [released] = await db
    .update(mtaDriversTable)
    .set({
      isAvailable: true,
      activeOfferTripId: null,
      offerExpiresAt: null,
    })
    .where(
      and(
        eq(mtaDriversTable.id, driverId),
        eq(mtaDriversTable.activeOfferTripId, tripId),
        isNull(mtaDriversTable.activeTripId),
      ),
    )
    .returning({ id: mtaDriversTable.id });

  if (released) {
    logger.info(
      { tripId, driverId },
      "MTA matching: driver offer reservation released",
    );
  }
}

async function confirmDriverBooking(driverId: number, tripId: number): Promise<boolean> {
  const [booked] = await db
    .update(mtaDriversTable)
    .set({
      isAvailable: false,
      activeOfferTripId: null,
      offerExpiresAt: null,
      activeTripId: tripId,
    })
    .where(
      and(
        eq(mtaDriversTable.id, driverId),
        eq(mtaDriversTable.activeOfferTripId, tripId),
        isNull(mtaDriversTable.activeTripId),
      ),
    )
    .returning({ id: mtaDriversTable.id });

  if (booked) {
    logger.info(
      { tripId, driverId },
      "MTA matching: driver offer reservation converted to booking",
    );
  }
  return Boolean(booked);
}

async function returnTripToPendingMatch(
  trip: { id: number; matchRetryCount: number },
  reason: "no_candidates" | "candidates_exhausted",
): Promise<void> {
  const matchRetryCount = trip.matchRetryCount + 1;
  const [updated] = await db
    .update(mtaTripsTable)
    .set({
      status: "pending_match",
      assignedDriverId: null,
      assignedDriverName: null,
      assignedDriverVehicle: null,
      matchRetryCount,
      rejectedDriverIds: [],
    })
    .where(
      and(
        eq(mtaTripsTable.id, trip.id),
        eq(mtaTripsTable.status, "offered"),
      ),
    )
    .returning({ id: mtaTripsTable.id });

  if (!updated) {
    logger.info(
      { tripId: trip.id, reason },
      "MTA matching: trip changed while matching — did not revert it",
    );
    return;
  }

  logger.warn(
    { tripId: trip.id, matchRetryCount, reason },
    reason === "no_candidates"
      ? "MTA matching: no available drivers within radius — trip remains pending_match"
      : "MTA matching: all candidates exhausted — trip reverted to pending_match",
  );
}

/**
 * Initiates the async matching flow for a trip.
 * Offers to drivers one-by-one until one accepts or the list is exhausted.
 * This runs in the background — do not await from request handlers.
 */
export async function startMatchingFlow(tripId: number): Promise<void> {
  // Claim the trip before reading candidates. A second import, retry, or
  // rematch trigger will see a non-pending status and exit instead of sending
  // duplicate offers for the same trip.
  const [trip] = await db
    .update(mtaTripsTable)
    .set({
      status: "offered",
      assignedDriverId: null,
      assignedDriverName: null,
      assignedDriverVehicle: null,
    })
    .where(
      and(
        eq(mtaTripsTable.id, tripId),
        eq(mtaTripsTable.status, "pending_match"),
      ),
    )
    .returning();

  if (!trip) {
    logger.info(
      { tripId },
      "MTA matching: skipped because trip is missing or already being handled",
    );
    return;
  }

  const lat = parseFloat(trip.pickupLat);
  const lng = parseFloat(trip.pickupLng);

  logger.info({ tripId, lat, lng }, "MTA matching: searching nearby drivers");

  const drivers = await findNearbyDrivers(lat, lng, DEFAULT_MATCH_RADIUS_MILES, trip.rejectedDriverIds);

  if (drivers.length === 0) {
    await returnTripToPendingMatch(trip, "no_candidates");
    return;
  }

  logger.info(
    { tripId, candidateCount: drivers.length },
    "MTA matching: found candidates",
  );

  for (const driver of drivers) {
    const reserved = await reserveDriverForOffer(driver.id, trip.id);
    if (!reserved) {
      logger.info(
        { tripId, driverId: driver.id },
        "MTA matching: skipped driver already handling another offer",
      );
      continue;
    }

    logger.info(
      { tripId, driverId: driver.id, distanceMiles: driver.distanceMiles },
      "MTA matching: driver reserved and trip offered",
    );

    const [offeredTrip] = await db
      .update(mtaTripsTable)
      .set({
        assignedDriverId: driver.externalDriverId,
        assignedDriverName: driver.name,
        assignedDriverVehicle: driver.vehicle,
      })
      .where(
        and(
          eq(mtaTripsTable.id, tripId),
          eq(mtaTripsTable.status, "offered"),
        ),
      )
      .returning({ id: mtaTripsTable.id });

    if (!offeredTrip) {
      await releaseDriverOffer(driver.id, trip.id);
      logger.info(
        { tripId, driverId: driver.id },
        "MTA matching: trip changed before offer delivery",
      );
      return;
    }

    let accepted = false;
    try {
      // Send push notification to driver app and wait for a status change.
      accepted = await notifyDriverOfTrip(driver, trip, OFFER_TIMEOUT_MS);
    } catch (err) {
      logger.error(
        { err, tripId, driverId: driver.id },
        "MTA matching: offer notification failed",
      );
    }

    if (accepted) {
      const matcherOwnedReservation = await confirmDriverBooking(driver.id, trip.id);
      logger.info(
        { tripId, driverId: driver.id, matcherOwnedReservation },
        "MTA matching: driver accepted",
      );

      // The driver-app acceptance endpoint clears activeOfferTripId in the
      // same transaction that books locally, so this CAS is false there and
      // cannot duplicate its partner call. Keep the legacy push-only booking
      // path, but only when matching itself still owns the reservation.
      if (
        matcherOwnedReservation
        && trip.broker === "triplink"
        && trip.brokerTripId
      ) {
        const attemptedAt = new Date();
        const [pendingConfirmation] = await db
          .update(mtaTripsTable)
          .set({
            partnerConfirmationStatus: "pending",
            partnerConfirmationAttemptedAt: attemptedAt,
            partnerConfirmationError: "outcome_unknown",
          })
          .where(
            and(
              eq(mtaTripsTable.id, trip.id),
              eq(mtaTripsTable.status, "booked"),
              eq(mtaTripsTable.assignedDriverId, driver.externalDriverId),
            ),
          )
          .returning({ id: mtaTripsTable.id });
        if (!pendingConfirmation) {
          logger.warn(
            { tripId, driverId: driver.id },
            "MTA matching: trip changed before partner confirmation",
          );
          return;
        }
        try {
          const result = await bookTripOnTripLink(trip.brokerTripId, driver.externalDriverId);
          const definitiveRejection = result.grpcStatus !== null
            && [3, 5, 7, 9, 11, 12, 16].includes(result.grpcStatus);
          const partnerConfirmationStatus = result.ok
            ? "confirmed"
            : definitiveRejection
              ? "failed"
              : "pending";
          const partnerConfirmationError = result.ok
            ? null
            : definitiveRejection
              ? "partner_rejected"
              : "outcome_unknown";
          await db
            .update(mtaTripsTable)
            .set({ partnerConfirmationStatus, partnerConfirmationError })
            .where(
              and(
                eq(mtaTripsTable.id, trip.id),
                eq(mtaTripsTable.status, "booked"),
                eq(mtaTripsTable.assignedDriverId, driver.externalDriverId),
              ),
            );
        } catch (err) {
          // Status remains pending with an attempt timestamp. Do not replay
          // this potentially non-idempotent request on a later matching pass.
          logger.error(
            { tripId, driverId: driver.id, err },
            "MTA matching: TripLink confirmation outcome is unknown",
          );
        }
      }

      return;
    }

    await releaseDriverOffer(driver.id, trip.id);

    const [currentTrip] = await db
      .select({
        status: mtaTripsTable.status,
        assignedDriverId: mtaTripsTable.assignedDriverId,
      })
      .from(mtaTripsTable)
      .where(eq(mtaTripsTable.id, trip.id));
    if (
      currentTrip?.status !== "offered"
      || currentTrip.assignedDriverId !== driver.externalDriverId
    ) {
      logger.info(
        { tripId, driverId: driver.id, status: currentTrip?.status },
        "MTA matching: trip status changed while driver considered the offer",
      );
      return;
    }

    logger.info(
      { tripId, driverId: driver.id },
      "MTA matching: driver did not respond, trying next",
    );
  }

  await returnTripToPendingMatch(trip, "candidates_exhausted");
}
