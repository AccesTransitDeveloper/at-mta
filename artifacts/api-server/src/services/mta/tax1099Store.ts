import { db, kvStoreTable, mtaDriversTable } from "@workspace/db";
import { desc, eq, like } from "drizzle-orm";
import { GenerateDriver1099Body } from "@workspace/api-zod";
import type { Tax1099Input, Tax1099Snapshot, TaxYear } from "./tax1099.js";

export interface Tax1099Store {
  driverExists(id: number): Promise<boolean>;
  draft(id: number, year: TaxYear): Promise<Tax1099Input | null>;
  saveDraft(id: number, year: TaxYear, input: Tax1099Input): Promise<void>;
  documents(id: number, year: TaxYear): Promise<Tax1099Snapshot[]>;
  document(id: number, year: TaxYear, documentId: string): Promise<Tax1099Snapshot | null>;
  generate(snapshot: Tax1099Snapshot): Promise<void>;
}

const prefix = (id: number, year: TaxYear) => `mta:tax:1099-nec:${id}:${year}:`;

export function createTax1099Store(database: Pick<typeof db, "select" | "insert" | "transaction">): Tax1099Store {
return {
  async driverExists(id) {
    const rows = await database.select({ id: mtaDriversTable.id }).from(mtaDriversTable)
      .where(eq(mtaDriversTable.id, id)).limit(1);
    return rows.length === 1;
  },
  async draft(id, year) {
    const [row] = await database.select().from(kvStoreTable).where(eq(kvStoreTable.key, prefix(id, year) + "draft"));
    return row ? GenerateDriver1099Body.parse(JSON.parse(row.value)) : null;
  },
  async saveDraft(id, year, input) {
    const value = JSON.stringify(input);
    await database.insert(kvStoreTable).values({ key: prefix(id, year) + "draft", value, updatedAt: new Date() })
      .onConflictDoUpdate({ target: kvStoreTable.key, set: { value, updatedAt: new Date() } });
  },
  async documents(id, year) {
    const rows = await database.select({ value: kvStoreTable.value }).from(kvStoreTable)
      .where(like(kvStoreTable.key, prefix(id, year) + "document:%"))
      .orderBy(desc(kvStoreTable.updatedAt)).limit(100);
    return rows.map((row) => JSON.parse(row.value) as Tax1099Snapshot);
  },
  async document(id, year, documentId) {
    const [row] = await database.select({ value: kvStoreTable.value }).from(kvStoreTable)
      .where(eq(kvStoreTable.key, prefix(id, year) + "document:" + documentId));
    return row ? JSON.parse(row.value) as Tax1099Snapshot : null;
  },
  async generate(snapshot) {
    await database.transaction(async (transaction) => {
      // No update/upsert on a generated document: historical inputs are immutable.
      await transaction.insert(kvStoreTable).values({
        key: prefix(snapshot.driverId, snapshot.year) + "document:" + snapshot.id,
        value: JSON.stringify(snapshot), updatedAt: new Date(snapshot.createdAt),
      });
      const value = JSON.stringify({ ...snapshot.input, reviewed: false });
      await transaction.insert(kvStoreTable).values({
        key: prefix(snapshot.driverId, snapshot.year) + "draft", value, updatedAt: new Date(),
      }).onConflictDoUpdate({ target: kvStoreTable.key, set: { value, updatedAt: new Date() } });
    });
  },
};
}

export const tax1099Store = createTax1099Store(db);
