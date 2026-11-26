import { db, kvStoreTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { sanitizeBrokerPayload } from "./brokerPayload.js";
import type { SentryV4SandboxStore } from "./sentryV4Sandbox.js";

// Fixed namespace: even a callback with a forged ID cannot write live trips,
// Core eligibility, stored broker tokens, or arbitrary KV entries.
const PREFIX = "sentry:v4:sandbox:";

export function createSentryV4SandboxStore(database: Pick<typeof db, "select" | "insert">): SentryV4SandboxStore {
  return {
  async get(key) {
    const [record] = await database.select({ value: kvStoreTable.value })
      .from(kvStoreTable).where(eq(kvStoreTable.key, PREFIX + key));
    return record ? JSON.parse(record.value) : null;
  },
  async put(key, value, revision) {
    const now = new Date();
    await database.insert(kvStoreTable).values({
      key: PREFIX + key,
      value: JSON.stringify(sanitizeBrokerPayload(value)),
      updatedAt: now,
    }).onConflictDoUpdate({
      target: kvStoreTable.key,
      set: { value: JSON.stringify(sanitizeBrokerPayload(value)), updatedAt: now },
      // Trip revisions are checked atomically by PostgreSQL, not select-then-write.
      // Equal/older deliveries keep the first stored revision, including after restart.
      ...(revision ? {
        setWhere: sql`(${kvStoreTable.value}::jsonb ->> 'last_modified_at')::timestamptz < ${revision}::timestamptz`,
      } : {}),
    });
  },
  };
}

export const sentryV4SandboxStore = createSentryV4SandboxStore(db);
