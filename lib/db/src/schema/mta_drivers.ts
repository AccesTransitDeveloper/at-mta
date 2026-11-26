import {
  pgTable,
  text,
  serial,
  timestamp,
  numeric,
  boolean,
  integer,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const mtaDriversTable = pgTable("mta_drivers", {
  id: serial("id").primaryKey(),
  externalDriverId: text("external_driver_id").notNull().unique(),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  vehicle: text("vehicle").notNull(),
  licensePlate: text("license_plate"),
  tlcLicenseNumber: text("tlc_license_number"),

  // Real-time location
  lat: numeric("lat", { precision: 10, scale: 7 }),
  lng: numeric("lng", { precision: 10, scale: 7 }),

  // Availability
  isAvailable: boolean("is_available").notNull().default(false),
  isOnline: boolean("is_online").notNull().default(false),
  // Written by the availability trigger, never by mobile/admin request bodies.
  dutyOfflineSince: timestamp("duty_offline_since", { withTimezone: true }),
  // MTA driver-app participation requires an explicit, versioned consent.
  mtaConsentAccepted: boolean("mta_consent_accepted").notNull().default(false),
  mtaConsentVersion: text("mta_consent_version"),
  mtaConsentAcceptedAt: timestamp("mta_consent_accepted_at", { withTimezone: true }),
  mtaConsentRevokedAt: timestamp("mta_consent_revoked_at", { withTimezone: true }),
  coreDocsReady: boolean("core_docs_ready").notNull().default(false),
  coreDocsUpdatedAt: timestamp("core_docs_updated_at", { withTimezone: true }),
  // The trip currently offered to this driver. This durable reservation prevents
  // concurrent matching flows from sending the driver more than one offer.
  activeOfferTripId: integer("active_offer_trip_id"),
  // The exact time the active offer expires. Recovery uses this per-driver
  // lease instead of a broad matching retry window.
  offerExpiresAt: timestamp("offer_expires_at", { withTimezone: true }),
  // The trip currently being served by this driver. Keeping ownership lets an
  // old completion or cancellation event avoid releasing a newer assignment.
  activeTripId: integer("active_trip_id"),

  // Broker push notification endpoint (e.g. FCM token or webhook URL)
  pushEndpoint: text("push_endpoint"),

  locationUpdatedAt: timestamp("location_updated_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const insertMtaDriverSchema = createInsertSchema(mtaDriversTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  dutyOfflineSince: true,
});
export type InsertMtaDriver = z.infer<typeof insertMtaDriverSchema>;
export type MtaDriver = typeof mtaDriversTable.$inferSelect;
