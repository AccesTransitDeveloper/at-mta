import { enforceMtaDuty } from "./drivingTime.js";
/**
 * Retry Queue for Unmatched MTA Trips
 *
 * Periodically re-runs the matching flow for trips stuck in `pending_match`.
 * Configurable via environment variables:
 *   RETRY_INTERVAL_MS   — how often to scan (default: 120_000 ms / 2 min)
 *   RETRY_AFTER_MINUTES — minimum age before a pending_match trip is retried (default: 5)
 *   MATCH_MAX_RETRIES   — how many auto-retry attempts before cancelling (default: 3)
 */

import { db, mtaDriversTable, mtaTripsTable } from "@workspace/db";
import { eq, and, lte, sql, or, isNull } from "drizzle-orm";
import { startMatchingFlow } from "./matchingEngine.js";
import { notifyBroker } from "./brokerNotifier.js";
import { logger } from "../../lib/logger.js";

class OfferRecoverySkipped extends Error {}

const RETRY_INTERVAL_MS = parseInt(
  process.env["RETRY_INTERVAL_MS"] ?? "120000",
  10,
);
const RETRY_AFTER_MINUTES = parseInt(
  process.env["RETRY_AFTER_MINUTES"] ?? "5",
  10,
);
const MATCH_MAX_RETRIES = parseInt(
  process.env["MATCH_MAX_RETRIES"] ?? "3",
  10,
);

async function recoverExpiredOffers(): Promise<number> {
  const offeredTrips = await db
    .select({
      trip: mtaTripsTable,
      driverId: mtaDriversTable.id,
    })
    .from(mtaTripsTable)
    .leftJoin(
      mtaDriversTable,
      eq(mtaDriversTable.activeOfferTripId, mtaTripsTable.id),
    )
    .where(
      and(
        eq(mtaTripsTable.status, "offered"),
        or(
          isNull(mtaDriversTable.id),
          isNull(mtaDriversTable.offerExpiresAt),
          lte(mtaDriversTable.offerExpiresAt, new Date()),
        ),
      ),
    );

  let recoveredCount = 0;
  for (const { trip } of offeredTrips) {
    let requeued = false;
    try {
      requeued = await db.transaction(async (tx) => {
        // Lock the trip before inspecting its current reservation. A candidate
        // may have timed out and been re-offered to another driver since the
        // outer scan read it.
        const [lockedTrip] = await tx
          .update(mtaTripsTable)
          .set({ updatedAt: new Date() })
          .where(
            and(
              eq(mtaTripsTable.id, trip.id),
              eq(mtaTripsTable.status, "offered"),
            ),
          )
          .returning({ id: mtaTripsTable.id });
        if (!lockedTrip) throw new OfferRecoverySkipped();

        const [reservedDriver] = await tx
          .select({
            id: mtaDriversTable.id,
            offerExpiresAt: mtaDriversTable.offerExpiresAt,
          })
          .from(mtaDriversTable)
          .where(eq(mtaDriversTable.activeOfferTripId, trip.id));

        const now = new Date();
        if (
          reservedDriver?.offerExpiresAt
          && reservedDriver.offerExpiresAt > now
        ) {
          throw new OfferRecoverySkipped();
        }

        if (reservedDriver) {
          const [releasedDriver] = await tx
            .update(mtaDriversTable)
            .set({
              isAvailable: true,
              activeOfferTripId: null,
              offerExpiresAt: null,
            })
            .where(
              and(
                eq(mtaDriversTable.id, reservedDriver.id),
                eq(mtaDriversTable.activeOfferTripId, trip.id),
                or(
                  isNull(mtaDriversTable.offerExpiresAt),
                  lte(mtaDriversTable.offerExpiresAt, now),
                ),
              ),
            )
            .returning({ id: mtaDriversTable.id });
          if (!releasedDriver) throw new OfferRecoverySkipped();
        }

        const [updatedTrip] = await tx
        .update(mtaTripsTable)
        .set({
          status: "pending_match",
          assignedDriverId: null,
          assignedDriverName: null,
          assignedDriverVehicle: null,
        })
        .where(
          and(
            eq(mtaTripsTable.id, trip.id),
            eq(mtaTripsTable.status, "offered"),
          ),
        )
        .returning({ id: mtaTripsTable.id });

        if (!updatedTrip) throw new OfferRecoverySkipped();
        return true;
      });
    } catch (err) {
      if (!(err instanceof OfferRecoverySkipped)) throw err;
    }

    if (!requeued) continue;
    recoveredCount += 1;
    logger.warn(
      { tripId: trip.id },
      "MTA retry-queue: recovered an unaccepted offer and released its driver",
    );
  }

  return recoveredCount;
}

/**
 * Single scan cycle:
 *  1. Cancel trips that have exceeded the max retry count and are stale.
 *  2. Trigger a new matching attempt for trips old enough and still under the limit.
 */
async function runScan(): Promise<void> {
  const cutoff = new Date(Date.now() - RETRY_AFTER_MINUTES * 60 * 1000);
  const recoveredOfferCount = await recoverExpiredOffers();

  // ── Step 1: cancel exhausted trips ──────────────────────────────────────
  const exhausted = await db
    .select()
    .from(mtaTripsTable)
    .where(
      and(
        eq(mtaTripsTable.status, "pending_match"),
        sql`${mtaTripsTable.matchRetryCount} >= ${MATCH_MAX_RETRIES}`,
        lte(mtaTripsTable.updatedAt, cutoff),
      ),
    );

  for (const trip of exhausted) {
    logger.warn(
      { tripId: trip.id, retries: trip.matchRetryCount },
      "MTA retry-queue: max retries reached — cancelling trip",
    );

    // Guard against a race where a dispatcher or driver booked the trip
    // between our SELECT and this UPDATE.
    const [cancelled] = await db
      .update(mtaTripsTable)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(mtaTripsTable.id, trip.id),
          eq(mtaTripsTable.status, "pending_match"),
        ),
      )
      .returning();

    if (cancelled) {
      notifyBroker(cancelled, "cancelled").catch((err) =>
        logger.error(
          { tripId: trip.id, err },
          "MTA retry-queue: failed to notify broker of cancellation",
        ),
      );
    }
  }

  // ── Step 2: retry pending trips within the attempt limit ─────────────────
  const candidates = await db
    .select()
    .from(mtaTripsTable)
    .where(
      and(
        eq(mtaTripsTable.status, "pending_match"),
        sql`${mtaTripsTable.matchRetryCount} < ${MATCH_MAX_RETRIES}`,
        lte(mtaTripsTable.updatedAt, cutoff),
      ),
    );

  if (
    candidates.length === 0
    && exhausted.length === 0
    && recoveredOfferCount === 0
  ) {
    return; // nothing to do — skip log noise
  }

  logger.warn(
    {
      candidateCount: candidates.length,
      cancelledCount: exhausted.length,
      recoveredOfferCount,
      retryAfterMinutes: RETRY_AFTER_MINUTES,
      maxRetries: MATCH_MAX_RETRIES,
    },
    "MTA retry-queue: scan found actionable trips",
  );

  for (const trip of candidates) {
    logger.warn(
      {
        tripId: trip.id,
        retryAttempt: trip.matchRetryCount + 1,
        maxRetries: MATCH_MAX_RETRIES,
      },
      "MTA retry-queue: re-triggering matching flow",
    );
    startMatchingFlow(trip.id).catch((err) =>
      logger.error(
        { tripId: trip.id, err },
        "MTA retry-queue: matching flow crashed",
      ),
    );
  }
}

/**
 * Starts the retry queue background loop.
 * Call once from server startup (index.ts).
 */
export function startRetryQueue(): void {
  const enforce = () => {
    void enforceMtaDuty().catch(() =>
      logger.warn({ code: "AT_DRIVING_TIME_UNAVAILABLE" }, "MTA duty worker will retry"));
  };
  enforce();
  setInterval(enforce, 30_000);
  logger.info(
    {
      intervalMs: RETRY_INTERVAL_MS,
      retryAfterMinutes: RETRY_AFTER_MINUTES,
      maxRetries: MATCH_MAX_RETRIES,
    },
    "MTA retry-queue: starting",
  );

  // Run an initial scan shortly after boot. Only offers older than the retry
  // threshold are recovered, so a newly delivered 30-second offer is never
  // revoked simply because the server started.
  setTimeout(() => {
    runScan()
      .catch((err) =>
        logger.error({ err }, "MTA retry-queue: initial scan failed"),
      );
  }, 10_000);

  setInterval(() => {
    runScan().catch((err) =>
      logger.error({ err }, "MTA retry-queue: periodic scan failed"),
    );
  }, RETRY_INTERVAL_MS);
}
