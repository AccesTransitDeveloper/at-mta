import {
  pgTable,
  text,
  serial,
  integer,
  timestamp,
  numeric,
  pgEnum,
  jsonb,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const mtaTripStatusEnum = pgEnum("mta_trip_status", [
  "pending_match",
  "offered",
  "booked",
  "driver_arrived",
  "trip_started",
  "trip_completed",
  "cancelled",
]);

export const mtaBrokerEnum = pgEnum("mta_broker", ["triplink", "myle", "other"]);

export const mtaTripsTable = pgTable("mta_trips", {
  id: serial("id").primaryKey(),
  brokerTripId: text("broker_trip_id").notNull().unique(),
  broker: text("broker").notNull(),
  // Latest complete trip message per broker channel. Never auth headers/tokens.
  brokerData: jsonb("broker_data").$type<Record<string, unknown>>(),
  status: mtaTripStatusEnum("status").notNull().default("pending_match"),

  // Pickup
  pickupLat: numeric("pickup_lat", { precision: 10, scale: 7 }).notNull(),
  pickupLng: numeric("pickup_lng", { precision: 10, scale: 7 }).notNull(),
  pickupAddress: text("pickup_address").notNull(),

  // Dropoff
  dropoffLat: numeric("dropoff_lat", { precision: 10, scale: 7 }).notNull(),
  dropoffLng: numeric("dropoff_lng", { precision: 10, scale: 7 }).notNull(),
  dropoffAddress: text("dropoff_address").notNull(),

  // Passenger
  passengerName: text("passenger_name").notNull(),
  passengerPhone: text("passenger_phone").notNull(),

  // Schedule
  scheduledTime: timestamp("scheduled_time", { withTimezone: true }),
  insuranceType: text("insurance_type").notNull().default("MTA"),

  // Assignment
  assignedDriverId: text("assigned_driver_id"),
  assignedDriverName: text("assigned_driver_name"),
  assignedDriverVehicle: text("assigned_driver_vehicle"),
  atOrderId: text("at_order_id"),
  etaMinutes: numeric("eta_minutes"),

  // Fare (in cents, from broker)
  fareCents: integer("fare_cents"),
  // Cash collected directly by the driver. A null value inherits the broker default.
  copayCents: integer("copay_cents"),

  // Broker webhook callback
  brokerCallbackUrl: text("broker_callback_url"),
  brokerHmacSecret: text("broker_hmac_secret"),

  // Retry tracking
  matchRetryCount: integer("match_retry_count").notNull().default(0),
  // Driver-app declines are excluded from the immediate retry of this trip.
  rejectedDriverIds: text("rejected_driver_ids").array().notNull().default(sql`ARRAY[]::text[]`),
  // Result of the external broker confirmation after driver-app acceptance.
  partnerConfirmationStatus: text("partner_confirmation_status"),
  // The single outbound booking attempt is never automatically replayed when
  // the partner API does not guarantee idempotency.
  partnerConfirmationAttemptedAt: timestamp("partner_confirmation_attempted_at", { withTimezone: true }),
  partnerConfirmationError: text("partner_confirmation_error"),

  // Timestamps
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const insertMtaTripSchema = createInsertSchema(mtaTripsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertMtaTrip = z.infer<typeof insertMtaTripSchema>;
export type MtaTrip = typeof mtaTripsTable.$inferSelect;
