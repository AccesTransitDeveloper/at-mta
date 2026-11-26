import assert from "node:assert/strict";
import { test } from "node:test";
import { brokerSnapshot, sanitizeBrokerPayload, captureTripProtobuf } from "../src/services/mta/brokerPayload.js";
import { canReadBrokerPayload, hideBrokerPayload } from "../src/services/mta/brokerPayloadAccess.js";
import { encodeStringField, encodeVarintField } from "../src/services/mta/triplinkClient.js";

test("preserves arbitrary broker fields, nested passengers, contacts and transport requirements", () => {
  const trip = {
    id: "test-trip", passenger: { name: "Test passenger", phone: "test-contact" },
    stops: [{ address: "Test pickup", lat: 41.1, lng: -74.1, apartment: "2" }],
    requirements: { wheelchair: true, companions: 2 },
    notes: "Use side entrance", unfamiliarField: { empty: null, enabled: false, zero: 0 },
  };
  const snapshot = brokerSnapshot("sentry-webhook", trip);
  assert.deepEqual((snapshot["sentry-webhook"] as { payload: unknown }).payload, trip);
  assert.match((snapshot["sentry-webhook"] as { receivedAt: string }).receivedAt, /^\d{4}-/);
  assert.deepEqual(sanitizeBrokerPayload({ Trip: { Passenger: trip.passenger, Note: trip.notes } }), {
    Trip: { Passenger: trip.passenger, Note: trip.notes },
  });
});

test("removes credentials recursively including callback URL credentials without changing trip data", () => {
  const result = sanitizeBrokerPayload({
    passengerPhone: "test-contact", api_key: "test-secret",
    nested: [{ access_token: "secret", Password: "secret", notes: "ordinary trip note" }],
    headers: { Authorization: "secret" },
    callback_url: "https://user:pass@example.com/trip?api_key=secret&id=5",
  }) as Record<string, unknown>;
  assert.equal(result.api_key, "[REDACTED]");
  assert.equal(result.headers, "[REDACTED]");
  assert.equal(result.passengerPhone, "test-contact");
  assert.equal(JSON.stringify(result).includes("secret"), false);
  assert.equal(JSON.stringify(result).includes("user:pass"), false);
  assert.ok(String(result.callback_url).includes("id=5"));
});

test("TripLink preserves every original byte, unknown fields and repeated field values", () => {
  const bytes = Buffer.concat([
    encodeStringField(1, "numeric-trip-id"),
    encodeStringField(91, "Extra detail"),
    encodeStringField(91, "Second detail"),
    encodeVarintField(92, 42),
  ]);
  const payload = captureTripProtobuf(bytes);
  assert.deepEqual(Buffer.from(payload.messageBase64 as string, "base64"), bytes);
  const fields = payload.fields as Record<string, { text?: string; value?: string }[]>;
  assert.deepEqual(fields.field_91!.map((entry) => entry.text), ["Extra detail", "Second detail"]);
  assert.equal(fields.field_92![0]!.value, "42");
});

test("complete broker payloads are absent from non-admin and nested mutation responses", () => {
  const body = { trip: { id: 4, brokerData: { private: "data" } }, passengerName: "Test" };
  assert.deepEqual(hideBrokerPayload([body], false), [{ trip: { id: 4, brokerData: null }, passengerName: "Test" }]);
  assert.equal(hideBrokerPayload(body, true), body);
});

test("only an administrator GET of one trip can access the complete broker payload", () => {
  for (const role of ["dispatcher", "financial_manager", "driver", ""]) {
    assert.equal(canReadBrokerPayload(role, "GET", "/mta/trips/4"), false);
  }
  for (const path of ["/mta/trips", "/mta/trips/4/payment-breakdown", "/mta/drivers"]) {
    assert.equal(canReadBrokerPayload("administrator", "GET", path), false);
  }
  assert.equal(canReadBrokerPayload("administrator", "PATCH", "/mta/trips/4/status"), false);
  assert.equal(canReadBrokerPayload("administrator", "GET", "/mta/trips/4"), true);
});

test("redacted trip responses preserve JSON dates for every role and response shape", () => {
  const timestamp = "2026-11-18T10:00:00.000Z";
  const createdAt = new Date(timestamp);
  const trip = {
    id: 4, createdAt, updatedAt: createdAt, scheduledTime: null,
    brokerData: { private: "must stay hidden" },
    driver: { locationUpdatedAt: createdAt, brokerData: { private: "hidden" } },
  };
  for (const role of ["administrator", "financial_manager", "dispatcher"]) {
    for (const [method, path, response] of [
      ["GET", "/mta/trips", [trip]],
      ["GET", "/mta/trips/4", trip],
      ["PATCH", "/mta/trips/4/status", { trip }],
    ] as const) {
      const allowed = canReadBrokerPayload(role, method, path);
      const wire = JSON.parse(JSON.stringify(hideBrokerPayload(response, allowed)));
      const result = Array.isArray(wire) ? wire[0] : wire.trip ?? wire;
      assert.equal(result.createdAt, timestamp);
      assert.equal(result.updatedAt, timestamp);
      assert.equal(result.driver.locationUpdatedAt, timestamp);
      assert.equal(result.scheduledTime, null);
      assert.ok(Number.isFinite(new Date(result.createdAt).getTime()));
      if (!allowed) {
        assert.equal(result.brokerData, null);
        assert.equal(result.driver.brokerData, null);
        assert.ok(!JSON.stringify(wire).includes("hidden"));
      }
    }
  }
  assert.equal(trip.createdAt, createdAt, "redaction must not mutate source data");
  assert.deepEqual(trip.brokerData, { private: "must stay hidden" });
});