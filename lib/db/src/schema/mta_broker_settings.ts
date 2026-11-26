import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * Financial defaults that are specific to each broker integration.
 * Values are stored in cents so all payment calculations remain integer-safe.
 */
export const mtaBrokerSettingsTable = pgTable("mta_broker_settings", {
  broker: text("broker").primaryKey(),
  defaultCopayCents: integer("default_copay_cents").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const insertMtaBrokerSettingsSchema = createInsertSchema(
  mtaBrokerSettingsTable,
).omit({ updatedAt: true });
export type InsertMtaBrokerSettings = z.infer<typeof insertMtaBrokerSettingsSchema>;
export type MtaBrokerSettings = typeof mtaBrokerSettingsTable.$inferSelect;