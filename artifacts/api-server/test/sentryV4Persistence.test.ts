import assert from "node:assert/strict";
import { test } from "node:test";
import { db, pool, kvStoreTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { createSentryV4SandboxStore } from "../src/services/mta/sentryV4SandboxStore.js";

test("PostgreSQL trip upsert is idempotent, ordered and rolls back all synthetic test writes", async () => {
  const rollback = new Error("Synthetic test transaction rollback");
  const key = `trip:LOCAL-ROLLBACK-${crypto.randomUUID()}`;
  try {
    await assert.rejects(db.transaction(async (tx) => {
      const store = createSentryV4SandboxStore(tx);
      const trip = { trip_id: key, last_modified_at: "2026-10-01T12:00:00Z",
        client: { phone: "0000000000" }, authorization: "synthetic-value" };
      await Promise.all([store.put(key, trip, trip.last_modified_at), store.put(key, trip, trip.last_modified_at)]);
      const [row] = await tx.select().from(kvStoreTable).where(eq(kvStoreTable.key, `sentry:v4:sandbox:${key}`));
      const stored = JSON.parse(row!.value);
      assert.equal(stored.authorization, "[REDACTED]");
      assert.equal(stored.client.phone, "0000000000");
      const newer = { ...trip, last_modified_at: "2026-10-02T12:00:00Z", status_id: 7 };
      await store.put(key, newer, newer.last_modified_at);
      await store.put(key, trip, trip.last_modified_at);
      assert.equal((await store.get(key) as { status_id: number }).status_id, 7);
      assert.deepEqual(await createSentryV4SandboxStore(tx).get(key), await store.get(key));
      throw rollback;
    }), (error) => error === rollback);
    const [remaining] = await db.select({ key: kvStoreTable.key })
      .from(kvStoreTable).where(eq(kvStoreTable.key, `sentry:v4:sandbox:${key}`));
    assert.equal(remaining, undefined);
  } finally {
    await pool.end();
  }
});
