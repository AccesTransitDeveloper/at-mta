import {
  pgTable,
  text,
  serial,
  timestamp,
  numeric,
  integer,
  pgEnum,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const commissionStatusEnum = pgEnum("commission_status", [
  "pending",
  "calculated",
  "paid",
  "failed",
]);

export const mtaCommissionsTable = pgTable("mta_commissions", {
  id: serial("id").primaryKey(),
  mtaTripId: integer("mta_trip_id").notNull(),
  brokerTripId: text("broker_trip_id").notNull(),
  broker: text("broker").notNull(),
  assignedDriverId: text("assigned_driver_id").notNull(),

  // Financial
  totalFareCents: integer("total_fare_cents"), // broker-reported fare in cents
  commissionRateBps: integer("commission_rate_bps").notNull().default(1500), // 15% = 1500 bps
  commissionAmountCents: integer("commission_amount_cents"), // calculated amount

  // QuickBooks
  quickbooksInvoiceId: text("quickbooks_invoice_id"),
  quickbooksPaymentRef: text("quickbooks_payment_ref"),

  status: commissionStatusEnum("status").notNull().default("pending"),
  calculatedAt: timestamp("calculated_at", { withTimezone: true }),
  paidAt: timestamp("paid_at", { withTimezone: true }),

  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const insertMtaCommissionSchema = createInsertSchema(
  mtaCommissionsTable,
).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertMtaCommission = z.infer<typeof insertMtaCommissionSchema>;
export type MtaCommission = typeof mtaCommissionsTable.$inferSelect;
