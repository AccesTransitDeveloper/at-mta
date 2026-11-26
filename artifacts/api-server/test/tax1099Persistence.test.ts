import test from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { db, pool, kvStoreTable } from "@workspace/db";
import { like } from "drizzle-orm";
import { createTax1099Store } from "../src/services/mta/tax1099Store.js";
import type { Tax1099Input, Tax1099Snapshot } from "../src/services/mta/tax1099.js";

test("PostgreSQL preserves annual drafts and immutable snapshots; synthetic changes are rolled back", async () => {
  const id = randomInt(1000000000, 2000000000);
  const keyPattern = `mta:tax:1099-nec:${id}:%`;
  const marker = new Error("rollback-synthetic-tax-test");
  const input: Tax1099Input = {
    payerName: "Synthetic test", payerStreet: "", payerCity: "", payerState: "",
    payerZip: "", payerPhone: "", payerTin: "", recipientName: "Synthetic test",
    recipientStreet: "", recipientCity: "", recipientState: "", recipientZip: "",
    recipientTinLast4: "", recipientTinType: "ssn", compensation: "1.23",
    cashTips: "", occupationCode: "", overtime: "", federalWithheld: "",
    stateLines: [], corrected: false, reviewed: true,
  };
  try {
    const collisions = await db.select({ key: kvStoreTable.key }).from(kvStoreTable)
      .where(like(kvStoreTable.key, keyPattern));
    assert.equal(collisions.length, 0);
    await assert.rejects(db.transaction(async (transaction) => {
      const store = createTax1099Store(transaction);
      await store.saveDraft(id, 2025, input);
      assert.equal((await store.draft(id, 2025))?.compensation, "1.23");
      assert.equal(await store.draft(id, 2026), null);
      const document: Tax1099Snapshot = {
        id: randomUUID(), driverId: id, year: 2025, input, corrected: false,
        compensation: "1.23", filingStatus: "not_filed",
        createdAt: new Date().toISOString(), createdByRole: "administrator",
      };
      await store.generate(document);
      await store.saveDraft(id, 2025, { ...input, compensation: "9.99", reviewed: false });
      assert.equal((await store.document(id, 2025, document.id))?.compensation, "1.23");
      assert.equal((await store.documents(id, 2025)).length, 1);
      assert.equal(await store.document(id + 1, 2025, document.id), null);
      assert.equal((await store.draft(id, 2025))?.compensation, "9.99");
      throw marker;
    }), (error) => error === marker);
    assert.equal((await db.select({ key: kvStoreTable.key }).from(kvStoreTable)
      .where(like(kvStoreTable.key, keyPattern))).length, 0);
  } finally { await pool.end(); }
});
