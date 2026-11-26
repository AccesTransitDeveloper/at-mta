/**
 * Broker Notifier
 *
 * Sends outbound webhook notifications back to the originating broker
 * whenever a trip status changes.
 */

import { signOutboundPayload } from "./hmacValidator.js";
import { logger } from "../../lib/logger.js";
import type { MtaTrip } from "@workspace/db";

export type BrokerTripStatus =
  | "booked"
  | "driver_arrived"
  | "trip_started"
  | "trip_completed"
  | "cancelled";

export interface BrokerNotificationPayload {
  trip_id: string;
  status: BrokerTripStatus;
  driver?: {
    id: string;
    name: string;
    vehicle: string;
  };
  eta_minutes?: number | null;
}

/**
 * Notifies the originating broker of a status change on the trip.
 * Fire-and-forget — errors are logged but not thrown.
 */
export async function notifyBroker(
  trip: MtaTrip,
  status: BrokerTripStatus,
): Promise<void> {
  if (!trip.brokerCallbackUrl) {
    logger.info(
      { tripId: trip.id, broker: trip.broker },
      "Broker notifier: no callback URL configured — skipping",
    );
    return;
  }

  const payload: BrokerNotificationPayload = {
    trip_id: trip.brokerTripId,
    status,
    ...(trip.assignedDriverId && {
      driver: {
        id: trip.assignedDriverId,
        name: trip.assignedDriverName ?? "AT Driver",
        vehicle: trip.assignedDriverVehicle ?? "",
      },
    }),
    eta_minutes: trip.etaMinutes ? parseFloat(trip.etaMinutes) : null,
  };

  const body = JSON.stringify(payload);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  // Sign outbound payload if broker HMAC secret is configured
  if (trip.brokerHmacSecret) {
    headers["X-Broker-Signature"] = signOutboundPayload(
      body,
      trip.brokerHmacSecret,
    );
  }

  try {
    const response = await fetch(trip.brokerCallbackUrl, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      logger.warn(
        {
          tripId: trip.id,
          broker: trip.broker,
          status: response.status,
        },
        "Broker notifier: broker returned non-2xx",
      );
    } else {
      logger.info(
        { tripId: trip.id, broker: trip.broker, newStatus: status },
        "Broker notifier: notification sent",
      );
    }
  } catch (err) {
    logger.error(
      { tripId: trip.id, broker: trip.broker, err },
      "Broker notifier: failed to deliver notification",
    );
  }
}
