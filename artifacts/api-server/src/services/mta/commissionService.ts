/**
 * Commission Service
 *
 * Calculates and records the 15% AT commission on completed MTA/broker trips.
 * Commission rate is stored in basis points (bps): 15% = 1500 bps.
 */

import { db, mtaCommissionsTable, mtaTripsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "../../lib/logger.js";
import {
  DEFAULT_COMMISSION_RATE_BPS,
  getCommissionRateBps,
} from "./paymentBreakdown.js";

/**
 * Creates a pending commission record when a trip is booked.
 */
export async function createPendingCommission(
  tripId: number,
  brokerTripId: string,
  broker: string,
  assignedDriverId: string,
): Promise<void> {
  try {
    await db.insert(mtaCommissionsTable).values({
      mtaTripId: tripId,
      brokerTripId,
      broker,
      assignedDriverId,
      commissionRateBps: await getCommissionRateBps(),
      status: "pending",
    });
    logger.info(
      { tripId, broker },
      "Commission service: pending commission record created",
    );
  } catch (err) {
    logger.error(
      { tripId, broker, err },
      "Commission service: failed to create commission record",
    );
  }
}

/**
 * Calculates the commission from the linked MTA trip's Rate and Copay.
 * The client never supplies financial values for this operation.
 */
export async function calculateCommission(
  commissionId: number,
): Promise<{
  commissionAmountCents: number;
  commissionRateBps: number;
}> {
  const [record] = await db
    .select()
    .from(mtaCommissionsTable)
    .where(eq(mtaCommissionsTable.id, commissionId));

  if (!record) {
    throw new Error(`Commission record ${commissionId} not found`);
  }

  const rateBps = record.commissionRateBps ?? DEFAULT_COMMISSION_RATE_BPS;
  const [trip] = await db
    .select({
      fareCents: mtaTripsTable.fareCents,
      copayCents: mtaTripsTable.copayCents,
    })
    .from(mtaTripsTable)
    .where(eq(mtaTripsTable.id, record.mtaTripId));

  if (!trip) {
    throw new Error(`Trip for commission ${commissionId} not found`);
  }

  const totalFareCents = (trip.fareCents ?? 0) + (trip.copayCents ?? 0);
  const commissionAmountCents = Math.round((totalFareCents * rateBps) / 10000);

  await db
    .update(mtaCommissionsTable)
    .set({
      totalFareCents,
      commissionAmountCents,
      status: "calculated",
      calculatedAt: new Date(),
    })
    .where(eq(mtaCommissionsTable.id, commissionId));

  logger.info(
    {
      commissionId,
      totalFareCents,
      commissionAmountCents,
      rateBps,
    },
    "Commission service: commission calculated",
  );

  return { commissionAmountCents, commissionRateBps: rateBps };
}

/**
 * Auto-calculates commission when a trip is marked completed.
 * Finds the commission record associated with the trip and calculates it.
 */
export async function autoCalculateOnTripComplete(tripId: number): Promise<void> {
  const [commission] = await db
    .select()
    .from(mtaCommissionsTable)
    .where(eq(mtaCommissionsTable.mtaTripId, tripId));

  if (!commission) {
    logger.warn(
      { tripId },
      "Commission service: no commission record found for completed trip",
    );
    return;
  }

  if (commission.status === "calculated" || commission.status === "paid") {
    logger.info(
      { tripId, commissionId: commission.id },
      "Commission service: commission already calculated",
    );
    return;
  }

  await calculateCommission(commission.id);

  // Also update the trip's commission status
  await db
    .update(mtaTripsTable)
    .set({ status: "trip_completed" })
    .where(eq(mtaTripsTable.id, tripId));
}
