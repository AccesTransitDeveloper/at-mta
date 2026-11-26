import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { PDFDocument } from "pdf-lib";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { GenerateDriver1099Body } from "@workspace/api-zod";
import { createTax1099Router } from "../src/routes/mta/tax1099.js";
import { taxErrorHandler } from "../src/middleware/taxErrorHandler.js";
import { amountCents, generationErrors, money, render1099 } from "../src/services/mta/tax1099.js";
import type { Tax1099Input, Tax1099Snapshot, TaxYear } from "../src/services/mta/tax1099.js";
import type { Tax1099Store } from "../src/services/mta/tax1099Store.js";

const input: Tax1099Input = {
  payerName: "Example Transport LLC", payerStreet: "100 Sample Street",
  payerCity: "New York", payerState: "NY", payerZip: "10001",
  payerPhone: "212-555-0100", payerTin: "123456789",
  recipientName: "Example Driver", recipientStreet: "200 Example Avenue",
  recipientCity: "Brooklyn", recipientState: "NY", recipientZip: "11201",
  recipientTinLast4: "6789", recipientTinType: "ssn",
  compensation: "12345.67", cashTips: "", occupationCode: "", overtime: "",
  federalWithheld: "123.45", stateLines: [{ state: "NY", payerStateNumber: "EXAMPLE", withheld: "12.34", income: "12345.67" }],
  corrected: false, reviewed: true,
};

function snapshot(year: TaxYear, data = input): Tax1099Snapshot {
  return {
    id: randomUUID(), driverId: 900001, year,
    createdAt: "2026-11-15T12:00:00.000Z", createdByRole: "administrator",
    corrected: data.corrected, compensation: money(data.compensation),
    filingStatus: "not_filed", input: structuredClone(data),
  };
}

function memoryStore(): Tax1099Store {
  const drafts = new Map<string, Tax1099Input>();
  const docs = new Map<string, Tax1099Snapshot>();
  return {
    async driverExists(id) { return id === 1 || id === 2; },
    async draft(id, year) { return structuredClone(drafts.get(`${id}:${year}`) ?? null); },
    async saveDraft(id, year, draft) { drafts.set(`${id}:${year}`, structuredClone(draft)); },
    async documents(id, year) { return [...docs.values()].filter(d => d.driverId === id && d.year === year).map(d => structuredClone(d)); },
    async document(id, year, docId) {
      const doc = docs.get(docId);
      return doc?.driverId === id && doc.year === year ? structuredClone(doc) : null;
    },
    async generate(doc) {
      assert.equal(docs.has(doc.id), false);
      docs.set(doc.id, structuredClone(doc));
      drafts.set(`${doc.driverId}:${doc.year}`, { ...structuredClone(doc.input), reviewed: false });
    },
  };
}

async function withServer(run: (base: string, store: Tax1099Store) => Promise<void>) {
  const store = memoryStore();
  const app = express();
  app.use(express.json());
  // Test-only identity injector, never imported into the application.
  app.use((req, _res, next) => {
    const role = req.header("x-test-role");
    req.session = { authenticated: role !== "anonymous", role } as never;
    next();
  });
  app.use(createTax1099Router(store));
  app.use("/mta/drivers/:id/tax", taxErrorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  try { await run(`http://127.0.0.1:${addr.port}`, store); }
  finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
}

const headers = { "x-test-role": "administrator", "content-type": "application/json" };
const path = "/mta/drivers/1/tax/1099-nec/2025";

function pdfText(bytes: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), "tax1099-test-"));
  try {
    const file = join(dir, "synthetic.pdf");
    writeFileSync(file, bytes);
    execFileSync("pdftotext", ["-layout", file, join(dir, "synthetic.txt")]);
    return readFileSync(join(dir, "synthetic.txt"), "utf8");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("amounts use exact cents without rounding or fare estimation", () => {
  assert.equal(amountCents("0.29"), 29);
  assert.equal(money("12345.6"), "12345.60");
  assert.equal(amountCents("999999999.99"), 99999999999);
  for (const invalid of ["-1", "1,000", "1.001", "1e3", "NaN", "1000000000"]) {
    assert.throws(() => amountCents(invalid));
  }
});

test("generation requires reviewed tax records, US addresses and proper year fields", () => {
  assert.deepEqual(generationErrors(input, 2025), []);
  assert(generationErrors({ ...input, reviewed: false }, 2025).length > 0);
  assert(generationErrors({ ...input, recipientState: "XX" }, 2025).length > 0);
  assert(generationErrors({ ...input, payerZip: "bad" }, 2025).length > 0);
  assert(generationErrors({ ...input, payerTin: "000000000" }, 2025).length > 0);
  assert(generationErrors({ ...input, cashTips: "1" }, 2025).length > 0);
  assert(generationErrors({ ...input, cashTips: "1" }, 2026).length > 0);
  assert(generationErrors({ ...input, cashTips: "99999", occupationCode: "000" }, 2026).length > 0);
  assert.deepEqual(generationErrors({ ...input, cashTips: "1", occupationCode: "000" }, 2026), []);
  assert.equal(GenerateDriver1099Body.safeParse({ ...input, recipientTinLast4: "123456789" }).success, false);
  assert.equal(GenerateDriver1099Body.safeParse({ ...input, stateLines: Array(3).fill(input.stateLines[0]) }).success, false);
});

for (const year of [2025, 2026] as const) {
  test(`${year} uses official Copy B, correct field mapping, masked TIN and recipient instructions only`, async () => {
    const data = year === 2026
      ? { ...input, cashTips: "10.01", occupationCode: "000,101", overtime: "20.02", corrected: true }
      : input;
    const bytes = await render1099(snapshot(year, data));
    const pdf = await PDFDocument.load(bytes);
    assert.equal(pdf.getPageCount(), 2);
    assert.equal(pdf.getForm().getFields().length, 0, "PDF must be flattened");
    const text = pdfText(bytes);
    for (const expected of ["Copy B", "Instructions for Recipient", String(year), "Example Transport LLC", "Example Driver", "XXX-XX-6789", "12-3456789", "12345.67", "123.45", "12.34", "NY EXAMPLE"]) {
      assert(text.includes(expected), `Missing expected synthetic field: ${expected}`);
    }
    assert(!text.includes("Copy A"));
    assert(!text.includes("Copy 1"));
    assert(!text.includes("Copy 2"));
    assert(!text.includes("123-45-6789"));
    if (year === 2026) {
      assert(text.includes("10.01"));
      assert(text.includes("20.02"));
      assert(text.includes("101"));
    }
  });
}

test("recipient EIN is masked as an EIN and cannot reveal a full TIN", async () => {
  const bytes = await render1099(snapshot(2026, { ...input, recipientTinType: "ein" }));
  assert(pdfText(bytes).includes("XX-XXX6789"));
});

test("all tax operations deny anonymous, dispatcher and unspecified roles", async () => {
  await withServer(async (base) => {
    for (const role of ["anonymous", "dispatcher", "unknown", ""]) {
      for (const [method, suffix] of [["GET", ""], ["PUT", ""], ["POST", "/documents"], ["GET", `/documents/${randomUUID()}/pdf`]]) {
        const response = await fetch(base + path + suffix, {
          method, headers: { ...headers, "x-test-role": role },
          ...(method === "PUT" || method === "POST" ? { body: JSON.stringify(input) } : {}),
        });
        assert.equal(response.status, role === "anonymous" ? 401 : 403);
        assert.match(response.headers.get("cache-control")!, /no-store/);
      }
    }
    const blocked = await fetch(base + path, { headers: { ...headers, origin: "https://untrusted.example" } });
    assert.equal(blocked.status, 403);
  });
});

test("partial annual drafts persist, normalize state and never carry accountant review", async () => {
  await withServer(async (base) => {
    const draft = { ...input, payerName: "", recipientName: "", compensation: "", payerState: "ny" };
    const saved = await fetch(base + path, { method: "PUT", headers, body: JSON.stringify(draft) });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).reviewed, false);
    const response = await fetch(base + path, { headers });
    const state = await response.json();
    assert.equal(state.draft.payerName, "");
    assert.equal(state.draft.payerState, "NY");
    const otherYear = await fetch(base + path.replace("2025", "2026"), { headers });
    assert.equal((await otherYear.json()).draft, null);
  });
});

test("immutable original and corrected versions are isolated by driver/year and downloadable", async () => {
  await withServer(async (base, store) => {
    const rejected = await fetch(base + path + "/documents", {
      method: "POST", headers, body: JSON.stringify({ ...input, reviewed: false }),
    });
    assert.equal(rejected.status, 400);
    assert.equal((await store.documents(1, 2025)).length, 0);
    const created = await fetch(base + path + "/documents", { method: "POST", headers, body: JSON.stringify(input) });
    assert.equal(created.status, 201);
    const original = await created.json();
    assert.equal(original.filingStatus, "not_filed");
    const changed = { ...input, compensation: "54321.00", corrected: true };
    const corrected = await fetch(base + path + "/documents", { method: "POST", headers, body: JSON.stringify(changed) });
    assert.equal(corrected.status, 201);
    assert.equal((await corrected.json()).corrected, true);
    assert.equal((await store.document(1, 2025, original.id))?.compensation, "12345.67");
    const state = await fetch(base + path, { headers: { ...headers, "x-test-role": "financial_manager" } });
    assert.equal((await state.json()).documents.length, 2);
    const url = `${base}${path}/documents/${original.id}/pdf`;
    const pdf = await fetch(url, { headers });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert(pdf.headers.get("content-disposition")?.includes("attachment"));
    assert(pdfText(new Uint8Array(await pdf.arrayBuffer())).includes("12345.67"));
    for (const forged of [url.replace("/drivers/1/", "/drivers/2/"), url.replace("/2025/", "/2026/")]) {
      assert.equal((await fetch(forged, { headers })).status, 404);
    }
    assert.equal((await fetch(base + path.replace("/1/", "/99999/"), { headers })).status, 404);
    assert.equal((await fetch(base + path.replace("2025", "2027"), { headers })).status, 400);
  });
});

test("corrected flag needs an original; invalid fields cannot create snapshots", async () => {
  await withServer(async (base, store) => {
    for (const data of [{ ...input, corrected: true }, { ...input, compensation: "-1" }, { ...input, recipientTinLast4: "123456789" }]) {
      const response = await fetch(base + path + "/documents", { method: "POST", headers, body: JSON.stringify(data) });
      assert.equal(response.status, 400);
    }
    assert.equal((await store.documents(1, 2025)).length, 0);
  });
});

test("malformed JSON cannot echo taxpayer input or stack traces", async () => {
  await withServer(async (base) => {
    const response = await fetch(base + path, {
      method: "PUT", headers, body: '{"payerName":"PRIVATE_TEST_VALUE",',
    });
    assert.equal(response.status, 400);
    const text = await response.text();
    assert(!text.includes("PRIVATE_TEST_VALUE"));
    assert.equal(JSON.parse(text).error, "Malformed tax request JSON.");
  });
});
