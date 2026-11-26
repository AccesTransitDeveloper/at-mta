import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Generic key-value store for server-side configuration that must
 * survive server restarts and deployments (e.g. auth tokens, secrets).
 */
export const kvStoreTable = pgTable("kv_store", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .$onUpdate(() => new Date()),
});
