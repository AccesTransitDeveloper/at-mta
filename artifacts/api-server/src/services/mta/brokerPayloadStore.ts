import { db, mtaTripsTable } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import { brokerSnapshot } from "./brokerPayload.js";

/** Merge one channel atomically: no lifecycle/assignment changes, no lost sources.
 * Repeated identical messages do not rewrite the row on every poll.
 */
export async function recordBrokerPayload(tripId: number, source: string, payload: unknown): Promise<void> {
  const snapshot = brokerSnapshot(source, payload);
  const entry = snapshot[source] as { payload: unknown };
  await db.update(mtaTripsTable).set({
    brokerData: sql`COALESCE(${mtaTripsTable.brokerData}, '{}'::jsonb) || ${JSON.stringify(snapshot)}::jsonb`,
  }).where(and(
    eq(mtaTripsTable.id, tripId),
    sql`${mtaTripsTable.brokerData} -> ${source} -> 'payload' IS DISTINCT FROM ${JSON.stringify(entry.payload)}::jsonb`,
  ));
}