import { Router, type IRouter, type Request, type Response } from "express";
import { and, eq, gte, isNull, or, sql, desc } from "drizzle-orm";
import { db, mtaDriversTable, mtaDutyIntervalsTable, mtaTripsTable } from "@workspace/db";
import { GetInternalDrivingTimeHistoryBody, GetInternalDrivingTimeHistoryResponse,
  GetInternalDrivingTimeWaybillResponse } from "@workspace/api-zod";
import { HISTORY_PATH, WAYBILL_PATH, verifyDutyProof } from "../../services/mta/dutyProtocol.js";

const router: IRouter = Router();
function authorized(req: Request, res: Response, path: string): string | null {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const parsed = GetInternalDrivingTimeHistoryBody.safeParse(req.body);
    const id: unknown = parsed.success ? parsed.data.driverId : null;
    if (Object.keys(req.body ?? {}).length !== 1 || !verifyDutyProof(path, id,
      req.get("X-AT-Duty-Time"), req.get("X-AT-Duty-Signature"))) {
      res.status(401).json({ error: "Invalid driving-time service proof" });
      return null;
    }
    return id;
  } catch {
    res.status(503).json({ error: "Driving-time synchronization is not configured" });
    return null;
  }
}

router.post("/internal/driving-time/history", async (req, res): Promise<void> => {
  const driverId = authorized(req, res, HISTORY_PATH);
  if (!driverId) return;
  const now = Date.now();
  const cutoff = new Date(now - 24 * 60 * 60_000);
  // Never silently treat pre-migration passenger time as zero.
  const missing = await db.select({ id: mtaTripsTable.id }).from(mtaTripsTable).where(and(
    eq(mtaTripsTable.assignedDriverId, driverId),
    or(eq(mtaTripsTable.status, "trip_started"),
      and(eq(mtaTripsTable.status, "trip_completed"), gte(mtaTripsTable.updatedAt, cutoff))),
    sql`NOT EXISTS (SELECT 1 FROM mta_passenger_intervals i WHERE i.trip_id = ${mtaTripsTable.id})`,
  )).limit(1);
  if (missing.length) {
    res.status(503).json({ error: "Historical passenger times require reconciliation" });
    return;
  }
  const [drivers, intervals] = await Promise.all([
    db.select({ online: mtaDriversTable.isOnline, offlineSince: mtaDriversTable.dutyOfflineSince,
      activeTripStatus: mtaTripsTable.status })
      .from(mtaDriversTable).leftJoin(mtaTripsTable, and(
        eq(mtaDriversTable.activeTripId, mtaTripsTable.id),
        eq(mtaTripsTable.assignedDriverId, driverId),
      )).where(eq(mtaDriversTable.externalDriverId, driverId)).limit(1),
    db.select().from(mtaDutyIntervalsTable).where(and(eq(mtaDutyIntervalsTable.driverId, driverId),
      or(isNull(mtaDutyIntervalsTable.endedAt), gte(mtaDutyIntervalsTable.endedAt, cutoff)))),
  ]);
  const driver = drivers[0];
  res.json(GetInternalDrivingTimeHistoryResponse.parse({
    protocolVersion: 1, driverId, serverTime: new Date(now).toISOString(),
    registered: Boolean(driver), online: driver?.online ?? false,
    hasAcceptedTrip: ["booked", "driver_arrived", "trip_started"].includes(driver?.activeTripStatus ?? ""),
    offlineSince: driver?.offlineSince?.toISOString() ?? null,
    trips: intervals.map(interval => ({
      id: `mta:${interval.tripId}`, status: interval.endedAt ? 70 : 50,
      timeline: [
        { status: 50, time: interval.startedAt.getTime() },
        ...(interval.endedAt ? [{ status: 70, time: interval.endedAt.getTime() }] : []),
      ],
    })),
  }));
});

router.post("/internal/driving-time/waybill", async (req, res): Promise<void> => {
  const driverId = authorized(req, res, WAYBILL_PATH);
  if (!driverId) return;
  const selection = {
    id: mtaTripsTable.id, status: mtaTripsTable.status,
    scheduledTime: mtaTripsTable.scheduledTime, createdAt: mtaTripsTable.createdAt,
    updatedAt: mtaTripsTable.updatedAt, passengerName: mtaTripsTable.passengerName,
    pickup: mtaTripsTable.pickupAddress, dropoff: mtaTripsTable.dropoffAddress,
    driverName: mtaTripsTable.assignedDriverName,
    plate: mtaDutyIntervalsTable.licensePlate, license: mtaDutyIntervalsTable.tlcLicenseNumber,
    endedAt: mtaDutyIntervalsTable.endedAt,
  };
  const read = (active: boolean) => db.select(selection).from(mtaTripsTable)
    .leftJoin(mtaDutyIntervalsTable, eq(mtaTripsTable.id, mtaDutyIntervalsTable.tripId))
    .where(and(eq(mtaTripsTable.assignedDriverId, driverId), active
      ? or(eq(mtaTripsTable.status, "booked"), eq(mtaTripsTable.status, "driver_arrived"),
        eq(mtaTripsTable.status, "trip_started"))
      : eq(mtaTripsTable.status, "trip_completed")))
    .orderBy(active ? desc(mtaTripsTable.createdAt)
      : desc(sql`COALESCE(${mtaDutyIntervalsTable.endedAt}, ${mtaTripsTable.updatedAt})`)).limit(1);
  const records = (await Promise.all([read(true), read(false)])).flat();
  // Minimal historical snapshot, no passenger phones or broker payloads.
  res.json(GetInternalDrivingTimeWaybillResponse.parse({ protocolVersion: 1, driverId, trips: records.map(trip => ({
    _id: `mta:${trip.id}`, uniqueId: `MTA-${trip.id}`,
    status: trip.status === "trip_completed" ? 70 : trip.status === "trip_started" ? 50 : 20,
    bookingTime: (trip.scheduledTime ?? trip.createdAt).getTime(),
    completedAt: (trip.endedAt ?? trip.updatedAt).getTime(),
    timezone: "America/New_York", customerDetail: { name: trip.passengerName },
    pickupAddress: { address: trip.pickup }, destinationAddresses: [{ address: trip.dropoff }],
    confirmedDriver: { name: trip.driverName, drivingLicense: trip.license,
      vehicleDetail: { plateNo: trip.plate } },
  })) }));
});
export default router;
