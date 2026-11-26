import { pgTable, integer, text, timestamp, check, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** Immutable accounting survives removal of a trip from the operational list. */
export const mtaDutyIntervalsTable = pgTable("mta_passenger_intervals", {
  tripId: integer("trip_id").primaryKey(),
  driverId: text("driver_id").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  driverName: text("driver_name"),
  licensePlate: text("license_plate"),
  tlcLicenseNumber: text("tlc_license_number"),
}, table => [
  check("mta_duty_positive", sql`${table.endedAt} IS NULL OR ${table.endedAt} >= ${table.startedAt}`),
  index("mta_duty_driver_time").on(table.driverId, table.startedAt),
]);
