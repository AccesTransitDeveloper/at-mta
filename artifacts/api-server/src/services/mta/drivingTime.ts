import type { Response } from "express";
import { db, mtaDriversTable } from "@workspace/db";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { coreDutyUrl, dutyProof } from "./dutyProtocol.js";
import { logger } from "../../lib/logger.js";

/** No mobile bearer token is persisted or reused for background dispatch. */
export async function readCombinedDuty(driverId: string) {
  if (!/^[a-f0-9]{24}$/.test(driverId)) throw new Error("A Core driver identity is required");
  const url = coreDutyUrl();
  const timestamp = String(Date.now());
  const response = await fetch(url, {
    method: "POST", signal: AbortSignal.timeout(5_000), redirect: "error",
    headers: {
      "Content-Type": "application/json", Accept: "application/json",
      "X-AT-Duty-Time": timestamp,
      "X-AT-Duty-Signature": dutyProof(url.pathname, driverId, timestamp),
    },
    body: JSON.stringify({ driverId }),
  });
  if (!response.ok) throw new Error("Combined driving-time service unavailable");
  const payload = await response.json() as {
    protocolVersion?: number; driverId?: string;
    data?: { blocked?: unknown; serverTime?: unknown; mtaDocumentsAllowed?: unknown };
  };
  if (payload.protocolVersion !== 1 || payload.driverId !== driverId
    || typeof payload.data?.blocked !== "boolean"
    || typeof payload.data.mtaDocumentsAllowed !== "boolean"
    || typeof payload.data.serverTime !== "string"
    || !Number.isFinite(Date.parse(payload.data.serverTime))
    || Math.abs(Date.now() - Date.parse(payload.data.serverTime)) > 30_000)
    throw new Error("Invalid combined driving-time response");
  return { blocked: payload.data.blocked || !payload.data.mtaDocumentsAllowed };
}

export async function dutyAllowsRoute(res: Response, driverId: string): Promise<boolean> {
  try {
    if (!(await readCombinedDuty(driverId)).blocked) return true;
    res.status(403).json({
      code: "AT_DRIVING_TIME_LIMIT",
      error: "Driver documents or passenger-time rules do not allow new MTA trips. Check your document approval and driving time.",
    });
  } catch {
    res.status(503).json({
      code: "AT_DRIVING_TIME_UNAVAILABLE",
      error: "Unable to verify driving time. New offers cannot be accepted right now.",
    });
  }
  return false;
}

export async function dutyEligible<T extends { externalDriverId: string }>(drivers: T[]): Promise<T[]> {
  const eligible: T[] = [];
  for (let offset = 0; offset < drivers.length; offset += 6) {
    const chunk = drivers.slice(offset, offset + 6);
    const checks = await Promise.all(chunk.map(async driver => {
      // A failing driver must not disable matching for everyone else.
      try { return !(await readCombinedDuty(driver.externalDriverId)).blocked; }
      catch {
        logger.warn({ code: "AT_DRIVING_TIME_UNAVAILABLE" }, "MTA candidate skipped: combined time could not be verified");
        return false;
      }
    }));
    eligible.push(...chunk.filter((_, index) => checks[index]));
  }
  return eligible;
}

let enforcing = false;
/** Restart-safe because intervals, offline transitions and the Core latch live in DBs. */
export async function enforceMtaDuty(): Promise<void> {
  if (enforcing) return;
  enforcing = true;
  try {
    const drivers = await db.select({
      externalDriverId: mtaDriversTable.externalDriverId,
    }).from(mtaDriversTable).where(or(
      eq(mtaDriversTable.isOnline, true), isNotNull(mtaDriversTable.activeTripId),
    ));
    for (const driver of drivers) {
      try {
        if (!(await readCombinedDuty(driver.externalDriverId)).blocked) continue;
        // Preserve an accepted trip, even when the passenger has not boarded.
        await db.update(mtaDriversTable).set({ isAvailable: false, isOnline: false })
          .where(and(eq(mtaDriversTable.externalDriverId, driver.externalDriverId),
            isNull(mtaDriversTable.activeTripId)));
      } catch {
        logger.warn({ code: "AT_DRIVING_TIME_UNAVAILABLE" }, "MTA driving-time enforcement will retry");
      }
    }
  } finally { enforcing = false; }
}
