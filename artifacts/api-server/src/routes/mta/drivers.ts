/**
 * AT Driver Routes
 * GET    /mta/drivers
 * POST   /mta/drivers
 * GET    /mta/drivers/:id
 * PATCH  /mta/drivers/:id
 * PATCH  /mta/drivers/:id/location
 * POST   /mta/drivers/nearby
 */

import { Router, type IRouter } from "express";
import { eq, and } from "drizzle-orm";
import { db, mtaDriversTable } from "@workspace/db";
import {
  RegisterMtaDriverBody,
  UpdateMtaDriverBody,
  UpdateDriverLocationBody,
  FindNearbyDriversBody,
} from "@workspace/api-zod";
import { findNearbyDrivers } from "../../services/mta/matchingEngine.js";
import { DEFAULT_MATCH_RADIUS_MILES } from "../../services/mta/matchingPolicy.js";

const router: IRouter = Router();

// POST /mta/drivers/nearby — must come before /:id to avoid route conflict
router.post("/mta/drivers/nearby", async (req, res): Promise<void> => {
  const parsed = FindNearbyDriversBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { lat, lng, radius_miles = DEFAULT_MATCH_RADIUS_MILES } = parsed.data;
  const drivers = await findNearbyDrivers(lat, lng, radius_miles);

  res.json(
    drivers.map((d) => ({
      id: d.id,
      externalDriverId: d.externalDriverId,
      name: d.name,
      vehicle: d.vehicle,
      lat: d.lat,
      lng: d.lng,
      distanceMiles: Math.round(d.distanceMiles * 100) / 100,
    })),
  );
});

// GET /mta/drivers
router.get("/mta/drivers", async (req, res): Promise<void> => {
  const conditions = [];

  if (req.query.available === "true") {
    conditions.push(eq(mtaDriversTable.isAvailable, true));
  }
  if (req.query.online === "true") {
    conditions.push(eq(mtaDriversTable.isOnline, true));
  }
  if (req.query.appConnected === "true") {
    conditions.push(eq(mtaDriversTable.mtaConsentAccepted, true));
  }

  const drivers = await db
    .select()
    .from(mtaDriversTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(mtaDriversTable.name);

  res.json(drivers);
});

// POST /mta/drivers
router.post("/mta/drivers", async (req, res): Promise<void> => {
  const parsed = RegisterMtaDriverBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [driver] = await db
    .insert(mtaDriversTable)
    .values({
      externalDriverId: parsed.data.externalDriverId,
      name: parsed.data.name,
      phone: parsed.data.phone,
      vehicle: parsed.data.vehicle,
      licensePlate: parsed.data.licensePlate ?? null,
      tlcLicenseNumber: parsed.data.tlcLicenseNumber?.trim() || null,
      pushEndpoint: parsed.data.pushEndpoint ?? null,
    })
    .returning();

  req.log.info(
    { driverId: driver.id },
    "MTA drivers: new driver registered",
  );

  res.status(201).json(driver);
});

// GET /mta/drivers/:id
router.get("/mta/drivers/:id", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid driver id" });
    return;
  }

  const [driver] = await db
    .select()
    .from(mtaDriversTable)
    .where(eq(mtaDriversTable.id, id));

  if (!driver) {
    res.status(404).json({ error: "Driver not found" });
    return;
  }

  res.json(driver);
});

// PATCH /mta/drivers/:id
router.patch("/mta/drivers/:id", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid driver id" });
    return;
  }

  const parsed = UpdateMtaDriverBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const updates: Record<string, unknown> = {};
  if (parsed.data.name !== undefined) updates.name = parsed.data.name;
  if (parsed.data.phone !== undefined) updates.phone = parsed.data.phone;
  if (parsed.data.vehicle !== undefined) updates.vehicle = parsed.data.vehicle;
  if (parsed.data.licensePlate !== undefined)
    updates.licensePlate = parsed.data.licensePlate;
  if (parsed.data.tlcLicenseNumber !== undefined)
    updates.tlcLicenseNumber = parsed.data.tlcLicenseNumber.trim() || null;
  if (parsed.data.isAvailable !== undefined)
    updates.isAvailable = parsed.data.isAvailable;
  if (parsed.data.isOnline !== undefined)
    updates.isOnline = parsed.data.isOnline;
  if (parsed.data.pushEndpoint !== undefined)
    updates.pushEndpoint = parsed.data.pushEndpoint;

  const [driver] = await db
    .update(mtaDriversTable)
    .set(updates as never)
    .where(eq(mtaDriversTable.id, id))
    .returning();

  if (!driver) {
    res.status(404).json({ error: "Driver not found" });
    return;
  }

  res.json(driver);
});

// PATCH /mta/drivers/:id/location
router.patch("/mta/drivers/:id/location", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid driver id" });
    return;
  }

  const parsed = UpdateDriverLocationBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const updateValues: Record<string, unknown> = {
    lat: String(parsed.data.lat),
    lng: String(parsed.data.lng),
    locationUpdatedAt: new Date(),
  };
  if (parsed.data.is_available !== undefined)
    updateValues.isAvailable = parsed.data.is_available;
  if (parsed.data.is_online !== undefined)
    updateValues.isOnline = parsed.data.is_online;

  const [driver] = await db
    .update(mtaDriversTable)
    .set(updateValues as never)
    .where(eq(mtaDriversTable.id, id))
    .returning();

  if (!driver) {
    res.status(404).json({ error: "Driver not found" });
    return;
  }

  res.json(driver);
});

export default router;
