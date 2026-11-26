/**
 * Broker Webhook Receiver
 * POST /mta/webhook/trip-request
 *
 * Validates HMAC signature (if secret is configured), persists the trip,
 * and kicks off the async matching engine.
 */

import { Router, type IRouter } from "express";
import { db, mtaTripsTable } from "@workspace/db";
import { brokerSnapshot } from "../../services/mta/brokerPayload.js";
import { recordBrokerPayload } from "../../services/mta/brokerPayloadStore.js";
import { eq } from "drizzle-orm";
import { ReceiveTripRequestBody } from "@workspace/api-zod";
import { validateBrokerHmac } from "../../services/mta/hmacValidator.js";
import { startMatchingFlow } from "../../services/mta/matchingEngine.js";
import { getDefaultCopayCents } from "../../services/mta/paymentBreakdown.js";

const router: IRouter = Router();

// Per-broker HMAC secrets from environment variables.
// Format: MTA_BROKER_SECRET_<BROKER_NAME_UPPER> e.g. MTA_BROKER_SECRET_TRIPLINK
function getBrokerSecret(broker: string): string | undefined {
  const key = `MTA_BROKER_SECRET_${broker.toUpperCase()}`;
  return process.env[key];
}

router.post(
  "/mta/webhook/trip-request",
  async (req, res): Promise<void> => {
    // HMAC validation (skip if no secret configured for this broker)
    const broker = req.body?.broker as string | undefined;
    if (broker) {
      const secret = getBrokerSecret(broker);
      if (secret) {
        const rawBody = JSON.stringify(req.body); // body already parsed by express.json()
        const sigHeader = req.headers["x-broker-signature"] as
          | string
          | undefined;
        if (!validateBrokerHmac(rawBody, sigHeader, secret)) {
          req.log.warn({ broker }, "MTA webhook: invalid HMAC signature");
          res.status(401).json({ error: "Invalid broker signature" });
          return;
        }
      }
    }

    // Validate body against OpenAPI schema
    const parsed = ReceiveTripRequestBody.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn(
        { errors: parsed.error.message },
        "MTA webhook: invalid request body",
      );
      res.status(400).json({ error: parsed.error.message });
      return;
    }

    const data = parsed.data;
    const [existing] = await db.select({ id: mtaTripsTable.id, broker: mtaTripsTable.broker })
      .from(mtaTripsTable).where(eq(mtaTripsTable.brokerTripId, data.trip_id)).limit(1);
    if (existing) {
      if (existing.broker !== data.broker) {
        res.status(409).json({ error: "Trip identifier belongs to another broker" });
        return;
      }
      await recordBrokerPayload(existing.id, "broker-webhook", req.body);
      res.status(200).json({ id: existing.id, message: "Broker trip data updated" });
      return;
    }
    const defaultCopayCents = await getDefaultCopayCents(data.broker);

    // Persist trip
    const [trip] = await db
      .insert(mtaTripsTable)
      .values({
        brokerTripId: data.trip_id,
        broker: data.broker,
        brokerData: brokerSnapshot('broker-webhook', req.body),
        status: "pending_match",
        pickupLat: String(data.pickup.lat),
        pickupLng: String(data.pickup.lng),
        pickupAddress: data.pickup.address,
        dropoffLat: String(data.dropoff.lat),
        dropoffLng: String(data.dropoff.lng),
        dropoffAddress: data.dropoff.address,
        passengerName: data.passenger.name,
        passengerPhone: data.passenger.phone,
        scheduledTime: data.scheduled_time
          ? new Date(data.scheduled_time)
          : null,
        insuranceType: data.insurance_type ?? "MTA",
        copayCents: defaultCopayCents,
        brokerCallbackUrl: data.callback_url ?? null,
      })
      .returning();

    req.log.info(
      { tripId: trip.id, brokerTripId: trip.brokerTripId, broker: trip.broker },
      "MTA webhook: trip request received and stored",
    );

    // Kick off matching in background (do not await)
    startMatchingFlow(trip.id).catch((err) => {
      req.log.error(
        { tripId: trip.id, err },
        "MTA matching: background flow crashed",
      );
    });

    res.status(202).json({
      id: trip.id,
      broker_trip_id: trip.brokerTripId,
      status: trip.status,
      message: "Trip request accepted. Driver matching initiated.",
    });
  },
);

export default router;
