import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import { createSentryV4Router } from "../src/routes/sentry/v4.js";
import {
  SANDBOX_FLEET_KEY, SANDBOX_SHIFTS_KEY, validateSandboxFixtures, validSentryTimestamp,
  type SentryV4SandboxStore,
} from "../src/services/mta/sentryV4Sandbox.js";

const TEST_KEY = "synthetic-local-test-key-not-a-real-credential";
function memoryStore() {
  const data = new Map<string, unknown>();
  let writes = 0;
  const store: SentryV4SandboxStore = {
    async get(key) { return data.get(key) ?? null; },
    async put(key, value, revision) {
      const existing = data.get(key) as { last_modified_at?: string } | undefined;
      if (revision && existing?.last_modified_at
        && Date.parse(existing.last_modified_at) >= Date.parse(revision)) return;
      data.set(key, structuredClone(value)); writes++;
    },
  };
  return { store, data, writes: () => writes };
}

async function withServer(
  action: (base: string, state: ReturnType<typeof memoryStore>) => Promise<void>,
  config = { enabled: true, key: TEST_KEY },
) {
  const state = memoryStore();
  const app = express();
  app.use(express.json());
  app.use("/api", createSentryV4Router(state.store, () => config));
  app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: "Processing failed" });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try { await action(`http://127.0.0.1:${address.port}/api/sentry/v4`, state); }
  finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}
const headers = { "x-sentry-api-key": TEST_KEY, "content-type": "application/json" };
const trip = {
  trip_id: "STY-SYNTHETIC-1-A", last_modified_at: "2026-10-01T12:00:00-04:00",
  status_id: 0, assignment_type_code: "BT",
  client: { client_id: "TEST-CLIENT", first_name: "Synthetic", phone: "0000000000" },
  prices: { copay: 0, unknown_price_field: 19 }, unknown: { nested: ["preserved"] },
};

test("all six callbacks reject unauthenticated access; disabled sandbox returns 503", async () => {
  const paths = [
    ["GET", "vehicle-location"], ["GET", "fleet-locations"], ["GET", "work-shifts"],
    ["POST", "trips"], ["POST", "driver-credentials"], ["POST", "vehicle-credentials"],
  ];
  await withServer(async (base, state) => {
    for (const [method, path] of paths) {
      assert.equal((await fetch(`${base}/${path}`, { method })).status, 401);
      assert.equal((await fetch(`${base}/${path}?api_key=wrong`, { method })).status, 401);
    }
    assert.equal(state.writes(), 0);
    assert.equal((await fetch(`${base}/fleet-locations?api_key=${TEST_KEY}`)).status, 200);
    assert.equal((await fetch(`${base}/fleet-locations`, {
      headers: { Authorization: `Bearer ${TEST_KEY}` },
    })).status, 200);
  });
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/fleet-locations`, { headers })).status, 503);
  }, { enabled: false, key: TEST_KEY });
});

test("batch returns 207/Processed, preserves payload, deduplicates and ignores older revisions", async () => {
  await withServer(async (base, state) => {
    const post = (data: unknown) => fetch(`${base}/trips`, {
      method: "POST", headers, body: JSON.stringify(data),
    });
    const first = await post([trip]);
    assert.equal(first.status, 207);
    assert.deepEqual(await first.json(), [{
      trip_id: trip.trip_id, http_status_code: 200, trip_processing_status_id: 0, error_message: null,
    }]);
    await post([trip, trip]);
    assert.equal(state.writes(), 1);
    assert.deepEqual(state.data.get(`trip:${trip.trip_id}`), trip);
    const newer = { ...trip, last_modified_at: "2026-10-02T12:00:00-04:00", status_id: 7, assignment_type_code: null };
    await post([newer]);
    await post([trip]);
    assert.equal(state.writes(), 2);
    assert.deepEqual(state.data.get(`trip:${trip.trip_id}`), newer);
    assert.equal((await post(trip)).status, 400);
    const partial = await post([{ ...trip, trip_id: "STY-SYNTHETIC-2-A" }, { status_id: 0 }]);
    assert.equal(partial.status, 207);
    const receipts = await partial.json() as { http_status_code: number }[];
    assert.deepEqual(receipts.map((receipt) => receipt.http_status_code), [200, 422]);
  });
});

test("trip persistence failure is HTTP 500, never a successful Processed acknowledgement", async () => {
  await withServer(async (base, state) => {
    state.store.put = async () => { throw new Error("Synthetic failure"); };
    const response = await fetch(`${base}/trips`, { method: "POST", headers, body: JSON.stringify([trip]) });
    assert.equal(response.status, 500);
    assert.equal(state.writes(), 0);
  });
});

test("GPS uses plate lookup, preserves stale timestamps and returns null for unknown locations", async () => {
  await withServer(async (base, state) => {
    state.data.set(SANDBOX_FLEET_KEY, [
      { license_plate_number: "TEST-ONLY-1", driver_license_number: "TEST-DMV-1",
        location: { lat: 40.7, lng: -74, timestamp: "2020-01-01T12:00:00Z" }, vehicle_status_id: 1 },
      { license_plate_number: "TEST-ONLY-2", location: null, vehicle_status_id: 0 },
    ]);
    assert.equal((await fetch(`${base}/vehicle-location`, { headers })).status, 400);
    assert.equal((await fetch(`${base}/vehicle-location?license_plate_number=unknown`, { headers })).status, 404);
    const response = await fetch(`${base}/vehicle-location?license_plate_number=TEST-ONLY-1`, { headers });
    assert.equal(response.status, 200);
    const vehicle = await response.json() as { location: { timestamp: string } };
    assert.equal(vehicle.location.timestamp, "2020-01-01T12:00:00Z");
    const fleet = await (await fetch(`${base}/fleet-locations`, { headers })).json() as { location: unknown }[];
    assert.equal(fleet.length, 2);
    assert.equal(fleet[1]!.location, null);
    assert.equal(state.writes(), 0);
  });
});

test("driver and vehicle approval notices retain Sentry IDs and never imply Core approvals", async () => {
  await withServer(async (base, state) => {
    const driver = { id: 1001, credentials_status_id: 2, is_approved_for_mta: 1,
      dmv_license: { license_number: "TEST-DMV-1", state_code: "NY" },
      mta_drug_screen: { status_id: 4, status_note: "Synthetic expired document" } };
    const vehicle = { id: 2001, credentials_status_id: 5,
      dmv_registration: { license_plate_number: "TEST-ONLY-1" } };
    for (const [path, notice] of [["driver-credentials", driver], ["vehicle-credentials", vehicle]] as const) {
      assert.equal((await fetch(`${base}/${path}`, { method: "POST", headers, body: JSON.stringify(notice) })).status, 200);
      assert.equal((await fetch(`${base}/${path}`, { method: "POST", headers, body: JSON.stringify({ id: 0 }) })).status, 422);
    }
    assert.deepEqual(state.data.get("driver-credentials:1001"), driver);
    assert.deepEqual(state.data.get("vehicle-credentials:2001"), vehicle);
    assert.equal(state.data.size, 2);
  });
});

test("work shifts are explicit, use Sentry IDs, and include overlap boundaries", async () => {
  await withServer(async (base, state) => {
    const common = { driver: { id: 1001 }, vehicle: { id: 2001 }, start_location: { lat: 40.7, lng: -74 } };
    const shifts = [
      { ...common, start_timestamp: "2026-10-01T08:00:00-04:00", end_timestamp: "2026-10-01T10:00:00-04:00" },
      { ...common, start_timestamp: "2026-10-01T15:00:00-04:00", end_timestamp: "2026-10-01T17:00:00-04:00" },
      { ...common, start_timestamp: "2026-10-01T06:00:00-04:00", end_timestamp: "2026-10-01T07:59:00-04:00" },
    ];
    state.data.set(SANDBOX_SHIFTS_KEY, shifts);
    const params = new URLSearchParams({ end_timestamp_min: "2026-10-01T10:00:00-04:00", start_timestamp_max: "2026-10-01T15:00:00-04:00" });
    const response = await fetch(`${base}/work-shifts?${params}`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), shifts.slice(0, 2));
    assert.equal((await fetch(`${base}/work-shifts`, { headers })).status, 400);
    assert.equal(state.writes(), 0);
  });
});

test("fixture setup requires sandbox marker and rejects duplicate plates and invalid dates", () => {
  assert.throws(() => validateSandboxFixtures({ fleet: [], shifts: [] }));
  assert.equal(validSentryTimestamp("2026-02-30T00:00:00Z"), false);
  assert.equal(validSentryTimestamp("2026-10-01"), false);
  assert.equal(validSentryTimestamp("2026-10-01T12:00:00-04:00"), true);
  assert.deepEqual(validateSandboxFixtures({ sandbox_only: true, fleet: [], shifts: [], bindings: [] }), {
    sandbox_only: true, fleet: [], shifts: [], bindings: [],
  });
  assert.throws(() => validateSandboxFixtures({ sandbox_only: true, fleet: [
    { license_plate_number: "TEST", location: null }, { license_plate_number: "TEST", location: null },
  ], shifts: [], bindings: [] }));
});
