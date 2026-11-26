import { timingSafeEqual } from "node:crypto";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { logger } from "../../lib/logger.js";
import {
  GetSentryV4FleetLocationsResponse,
  GetSentryV4VehicleLocationQueryParams,
  GetSentryV4VehicleLocationResponse,
  GetSentryV4WorkShiftsResponse,
  ReceiveSentryV4DriverCredentialsBody,
  ReceiveSentryV4TripsBodyItem,
  ReceiveSentryV4TripsResponse,
  ReceiveSentryV4VehicleCredentialsBody,
} from "@workspace/api-zod";
import {
  sandboxFleet, sandboxShifts, validSentryTimestamp,
  type SentryV4SandboxStore,
} from "../../services/mta/sentryV4Sandbox.js";

export function createSentryV4Router(
  store: SentryV4SandboxStore,
  config: () => { enabled: boolean; key?: string },
): IRouter {
  const router = Router();
  router.use("/sentry/v4", (req, res, next) => {
    const { enabled, key } = config();
    if (!enabled || !key || key.length < 32) {
      res.status(503).json({ error: "Sentry v4 sandbox callbacks are not configured" });
      return;
    }
    const query = req.query["api_key"];
    const supplied = req.get("x-sentry-api-key")
      ?? req.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]
      ?? (typeof query === "string" ? query : undefined);
    const expected = Buffer.from(key);
    const actual = Buffer.from(supplied ?? "");
    if (!supplied || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/sentry/v4/vehicle-location", async (req, res) => {
    // Generated query schemas coerce missing values to strings; check presence first.
    const plate = req.query["license_plate_number"];
    const parsed = typeof plate === "string"
      ? GetSentryV4VehicleLocationQueryParams.safeParse({ license_plate_number: plate }) : null;
    if (!parsed?.success) {
      res.status(400).json({ error: "license_plate_number is required" });
      return;
    }
    const vehicle = (await sandboxFleet(store)).find(
      (item) => item.license_plate_number === parsed.data.license_plate_number,
    );
    if (!vehicle) {
      res.status(404).json({ error: "Sandbox vehicle not found" });
      return;
    }
    GetSentryV4VehicleLocationResponse.parse(vehicle);
    res.json(vehicle);
  });

  router.get("/sentry/v4/fleet-locations", async (_req, res) => {
    const fleet = await sandboxFleet(store);
    GetSentryV4FleetLocationsResponse.parse(fleet);
    res.json(fleet);
  });

  router.post("/sentry/v4/trips", async (req, res) => {
    if (!Array.isArray(req.body) || req.body.length > 500) {
      res.status(400).json({ error: "Expected a JSON array of at most 500 trips" });
      return;
    }
    const receipts = [];
    for (const raw of req.body as unknown[]) {
      const parsed = ReceiveSentryV4TripsBodyItem.safeParse(raw);
      const object = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const id = typeof object.trip_id === "string" ? object.trip_id : "";
      if (!parsed.success || !validSentryTimestamp(object.last_modified_at)) {
        receipts.push({
          trip_id: id, http_status_code: 422, trip_processing_status_id: 3,
          error_message: "Invalid trip_id, last_modified_at, status_id or assignment_type_code",
        });
        continue;
      }
      // Keep nested client/price/rerouting/unknown fields, not the Zod-stripped object.
      await store.put(`trip:${parsed.data.trip_id}`, object, object.last_modified_at);
      receipts.push({
        trip_id: parsed.data.trip_id, http_status_code: 200,
        trip_processing_status_id: 0, error_message: null,
      });
    }
    // An exception saving any item produces HTTP 500; never claim it was stored.
    // Sentry can retry the batch safely because previously stored trips are idempotent.
    res.status(207).json(ReceiveSentryV4TripsResponse.parse(receipts));
  });

  router.post("/sentry/v4/driver-credentials", async (req, res) => {
    const parsed = ReceiveSentryV4DriverCredentialsBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: "Invalid driver credential notification" });
      return;
    }
    await store.put(`driver-credentials:${parsed.data.id}`, req.body);
    res.sendStatus(200);
  });

  router.post("/sentry/v4/vehicle-credentials", async (req, res) => {
    const parsed = ReceiveSentryV4VehicleCredentialsBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: "Invalid vehicle credential notification" });
      return;
    }
    await store.put(`vehicle-credentials:${parsed.data.id}`, req.body);
    res.sendStatus(200);
  });

  router.get("/sentry/v4/work-shifts", async (req, res) => {
    const max = req.query["start_timestamp_max"];
    const min = req.query["end_timestamp_min"];
    if (!validSentryTimestamp(max) || !validSentryTimestamp(min) || Date.parse(min) > Date.parse(max)) {
      res.status(400).json({ error: "Valid end_timestamp_min <= start_timestamp_max are required" });
      return;
    }
    const shifts = (await sandboxShifts(store)).filter(
      (shift) => Date.parse(shift.end_timestamp) >= Date.parse(min)
        && Date.parse(shift.start_timestamp) <= Date.parse(max),
    );
    GetSentryV4WorkShiftsResponse.parse(shifts);
    res.json(shifts);
  });
  // Unknown broker URLs must not fall through into the admin session gate.
  router.use("/sentry/v4", (_req, res) => {
    res.status(404).json({ error: "Unknown Sentry sandbox callback" });
  });
  router.use("/sentry/v4", (_err: unknown, req: Request, res: Response, _next: NextFunction) => {
    // Neither database error details nor notification bodies may enter the logs.
    logger.error({ path: req.path }, "Sentry v4 sandbox processing failed");
    res.status(500).json({ error: "Sandbox processing failed; retry the delivery" });
  });
  return router;
}
