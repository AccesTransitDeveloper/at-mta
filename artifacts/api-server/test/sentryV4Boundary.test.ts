import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import { createSentrySandboxBoundary, type SentrySandboxBoundaryConfig } from "../src/middleware/sentrySandboxBoundary.js";
import { createSentryV4Router } from "../src/routes/sentry/v4.js";
import { sentryV4CallbackConfig } from "../src/services/mta/sentryV4Config.js";
import { SANDBOX_FLEET_KEY, type SentryV4SandboxStore } from "../src/services/mta/sentryV4Sandbox.js";

const HOST = "sentry-test.mta-accessibletransit.com";
const KEY = "synthetic-host-boundary-key-not-a-real-secret";

async function withServer(
  settings: SentrySandboxBoundaryConfig,
  action: (request: (path: string, init?: RequestInit) => Promise<Response>) => Promise<void>,
  key = KEY,
  runtimeEnv?: Readonly<Record<string, string | undefined>>,
) {
  const values = new Map<string, unknown>([[SANDBOX_FLEET_KEY, [
    { license_plate_number: "HOST-TEST-ONLY", driver_license_number: null, location: null },
  ]]]);
  const store: SentryV4SandboxStore = {
    async get(name) { return values.get(name) ?? null; },
    async put(name, value) { values.set(name, value); },
  };
  const app = express();
  app.set("trust proxy", 1);
  app.use(createSentrySandboxBoundary(() => settings));
  app.use(express.json());
  app.get("/api/healthz", (_req, res) => { res.json({ status: "ok" }); });
  app.use("/api", createSentryV4Router(store, () => runtimeEnv
    ? sentryV4CallbackConfig(runtimeEnv) : { enabled: true, key }));
  // Stand-ins assert that ordinary routes remain reachable only on the main host.
  app.get("/api/auth/me", (_req, res) => { res.json({ main_route: true }); });
  app.get("/api/mta/trips", (_req, res) => { res.json({ main_route: true }); });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await action((path, init = {}) => {
      // Node fetch owns the actual Host header; simulate Replit's trusted proxy
      // hostname explicitly instead of a Host override that fetch discards.
      const headers = new Headers({ "x-forwarded-host": HOST, "x-sentry-api-key": KEY });
      new Headers(init.headers).forEach((value, name) => {
        const header = name === "host" ? "x-forwarded-host" : name;
        if (value === "") headers.delete(header);
        else headers.set(header, value);
      });
      return fetch(`http://127.0.0.1:${address.port}${path}`, { ...init, headers });
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("published sandbox hostname serves all six callbacks without an admin session", async () => {
  await withServer({ host: HOST, production: true }, async (request) => {
    for (const path of [
      "fleet-locations", "vehicle-location?license_plate_number=HOST-TEST-ONLY",
      "work-shifts?end_timestamp_min=2026-10-15T00:00:00Z&start_timestamp_max=2026-10-16T00:00:00Z",
    ]) assert.equal((await request(`/api/sentry/v4/${path}`)).status, 200);
    const body = {
      trip_id: "STY-SYNTHETIC-HOST-ONLY", last_modified_at: "2026-10-15T00:00:00Z",
      status_id: 0, assignment_type_code: "BT",
    };
    const posted = await request("/api/sentry/v4/trips", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([body]),
    });
    assert.equal(posted.status, 207);
    const receipt = await posted.json() as { trip_processing_status_id: number }[];
    assert.equal(receipt[0]!.trip_processing_status_id, 0);
    for (const endpoint of ["driver-credentials", "vehicle-credentials"]) {
      assert.equal((await request(`/api/sentry/v4/${endpoint}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: 999001, credentials_status_id: 1 }),
      })).status, 200);
    }
  });
});

test("dedicated host denies live/admin/legacy broker paths; main host is unchanged", async () => {
  await withServer({ host: HOST, production: true }, async (request) => {
    for (const path of ["/api/auth/me", "/api/auth/login", "/api/mta/trips",
      "/api/mta/driver-app/offers", "/api/sentry/trip", "/api/sentry/v4evil"]) {
      assert.equal((await request(path)).status, 404);
    }
    assert.equal((await request("/api/healthz")).status, 200);
    for (const path of ["/api/auth/me", "/api/mta/trips"]) {
      assert.equal((await request(path, { headers: { host: "mta-accessibletransit.com" } })).status, 200);
    }
    assert.equal((await request("/api/sentry/v4/fleet-locations", {
      headers: { host: "mta-accessibletransit.com" },
    })).status, 404);
  });
});

test("callback key is separate from cookies; all supported transports are accepted", async () => {
  await withServer({ host: HOST, production: true }, async (request) => {
    const path = "/api/sentry/v4/fleet-locations";
    assert.equal((await request(path, { headers: {
      "x-sentry-api-key": "", cookie: "connect.sid=synthetic-admin-cookie",
    } })).status, 401);
    assert.equal((await request(`${path}?api_key=${KEY}`, {
      headers: { "x-sentry-api-key": "" },
    })).status, 200);
    assert.equal((await request(path, {
      headers: { "x-sentry-api-key": "", authorization: `Bearer ${KEY}` },
    })).status, 200);
    assert.equal((await request("/api/sentry/v4/not-a-callback")).status, 404);
  });
});

test("published hostname configuration fails closed; development callbacks remain usable", async () => {
  for (const host of [undefined, `https://${HOST}`]) {
    await withServer({ host, production: true }, async (request) => {
      assert.equal((await request("/api/sentry/v4/fleet-locations")).status, 503);
      assert.equal((await request("/api/auth/me", {
        headers: { host: "mta-accessibletransit.com" },
      })).status, 200);
    });
  }
  await withServer({ production: false }, async (request) => {
    assert.equal((await request("/api/sentry/v4/fleet-locations", {
      headers: { host: "localhost" },
    })).status, 200);
  });
  await withServer({ host: HOST.toUpperCase(), production: true }, async (request) => {
    assert.equal((await request("/api/sentry/v4/fleet-locations", {
      headers: { host: `${HOST}:443` },
    })).status, 200);
  });
});

test("too-short server-side callback key disables the sandbox rather than weakening auth", async () => {
  await withServer({ host: HOST, production: true }, async (request) => {
    assert.equal((await request("/api/sentry/v4/fleet-locations")).status, 503);
  }, "too-short");
});

const LEGACY_KEY = "synthetic-existing-broker-key-plus+amp&hash#only-test";
const keyEnv = {
  SENTRY_V4_CALLBACKS_MODE: "sandbox",
  SENTRY_V4_CALLBACK_KEY: KEY,
  SENTRY_API_KEY: LEGACY_KEY,
};

test("callback key source is explicit, single-key and sandbox-only", () => {
  assert.equal(sentryV4CallbackConfig(keyEnv).key, KEY);
  assert.equal(sentryV4CallbackConfig({ ...keyEnv, SENTRY_V4_CALLBACK_KEY_SOURCE: "dedicated" }).key, KEY);
  assert.equal(sentryV4CallbackConfig({ ...keyEnv, SENTRY_V4_CALLBACK_KEY_SOURCE: "legacy" }).key, LEGACY_KEY);
  assert.deepEqual(sentryV4CallbackConfig({
    ...keyEnv, SENTRY_V4_CALLBACKS_MODE: "production", SENTRY_V4_CALLBACK_KEY_SOURCE: "legacy",
  }), { enabled: false, key: undefined });
});

test("selected existing broker key works in query/header/Bearer; other keys and live routes remain denied", async () => {
  await withServer({ host: HOST, production: true }, async (request) => {
    const query = new URLSearchParams({ api_key: LEGACY_KEY, company_ein: "TEST-ONLY" });
    const response = await request(`/api/sentry/v4/trips?${query}`, {
      method: "POST", headers: { "x-sentry-api-key": "", "content-type": "application/json" },
      body: "[]",
    });
    assert.equal(response.status, 207);
    assert.deepEqual(await response.json(), []);
    assert.equal((await request("/api/sentry/v4/fleet-locations", {
      headers: { "x-sentry-api-key": LEGACY_KEY },
    })).status, 200);
    assert.equal((await request("/api/sentry/v4/fleet-locations", {
      headers: { "x-sentry-api-key": "", authorization: `Bearer ${LEGACY_KEY}` },
    })).status, 200);
    // The former dedicated key is NOT retained as a second accepted key.
    assert.equal((await request("/api/sentry/v4/fleet-locations")).status, 401);
    assert.equal((await request("/api/sentry/v4/fleet-locations", {
      headers: { "x-sentry-api-key": "arbitrary-invalid-key" },
    })).status, 401);
    assert.equal((await request("/api/sentry/v4/fleet-locations", {
      headers: { "x-sentry-api-key": "" },
    })).status, 401);
    assert.equal((await request("/api/mta/trips", {
      headers: { "x-sentry-api-key": LEGACY_KEY },
    })).status, 404);
    assert.equal((await request("/api/sentry/v4/fleet-locations", {
      headers: { host: "mta-accessibletransit.com", "x-sentry-api-key": LEGACY_KEY },
    })).status, 404);
  }, KEY, { ...keyEnv, SENTRY_V4_CALLBACK_KEY_SOURCE: "legacy" });
});

test("missing selected key or invalid source fails closed without credential fallback", async () => {
  for (const env of [
    { ...keyEnv, SENTRY_V4_CALLBACK_KEY_SOURCE: "legacy", SENTRY_API_KEY: undefined },
    { ...keyEnv, SENTRY_V4_CALLBACK_KEY_SOURCE: "dedicated", SENTRY_V4_CALLBACK_KEY: undefined },
    { ...keyEnv, SENTRY_V4_CALLBACK_KEY_SOURCE: "unknown" },
    { ...keyEnv, SENTRY_V4_CALLBACK_KEY_SOURCE: "legacy", SENTRY_API_KEY: "short" },
    { ...keyEnv, SENTRY_V4_CALLBACK_KEY_SOURCE: "legacy", SENTRY_V4_CALLBACKS_MODE: "off" },
  ]) {
    await withServer({ host: HOST, production: true }, async (request) => {
      assert.equal((await request("/api/sentry/v4/fleet-locations", {
        headers: { "x-sentry-api-key": LEGACY_KEY },
      })).status, 503);
    }, KEY, env);
  }
});
