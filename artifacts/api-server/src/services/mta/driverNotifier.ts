/**
 * Driver Notifier
 *
 * Sends a trip offer to a driver via their push endpoint (webhook/FCM URL).
 * Waits up to timeoutMs for an acceptance response (simulated via polling DB).
 * In a production setup this would use Socket.io or FCM — here we send an
 * HTTP POST to the driver's pushEndpoint and poll the trip status.
 */

import { db, mtaTripsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "../../lib/logger.js";
import type { DriverWithDistance } from "./matchingEngine.js";
import type { MtaTrip } from "@workspace/db";

export async function notifyDriverOfTrip(
  driver: DriverWithDistance,
  trip: MtaTrip,
  timeoutMs: number,
): Promise<boolean> {
  const payload = {
    event: "mta_trip_offer",
    trip_id: trip.id,
    broker_trip_id: trip.brokerTripId,
    pickup_address: trip.pickupAddress,
    dropoff_address: trip.dropoffAddress,
    passenger_name: trip.passengerName,
    insurance_type: trip.insuranceType,
    scheduled_time: trip.scheduledTime,
  };

  // Attempt to deliver notification to driver's push endpoint
  if (driver.pushEndpoint) {
    try {
      await fetch(driver.pushEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      logger.info(
        { driverId: driver.id, tripId: trip.id },
        "MTA notifier: push notification delivered",
      );
    } catch (err) {
      logger.warn(
        { driverId: driver.id, tripId: trip.id, err },
        "MTA notifier: push notification failed (continuing to poll)",
      );
    }
  } else {
    logger.warn(
      { driverId: driver.id },
      "MTA notifier: no push endpoint for driver",
    );
  }

  // Poll for acceptance
  const deadline = Date.now() + timeoutMs;
  const pollInterval = 2000;

  while (Date.now() < deadline) {
    await sleep(pollInterval);
    const [current] = await db
      .select({ status: mtaTripsTable.status })
      .from(mtaTripsTable)
      .where(eq(mtaTripsTable.id, trip.id));

    if (current?.status === "booked") {
      return true;
    }
    if (
      current?.status === "cancelled" ||
      current?.status === "pending_match"
    ) {
      return false;
    }
  }

  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
