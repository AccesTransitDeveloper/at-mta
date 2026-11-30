import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { dutyProof, verifyDutyProof, coreDutyUrl } from "../src/services/mta/dutyProtocol.js";
import { readCombinedDuty, dutyAllowsRoute } from "../src/services/mta/drivingTime.js";

const id = "1234567890abcdef12345678";
const path = "/api/driver/internal/driving-time/status";
process.env.DRIVING_TIME_SYNC_SECRET = "test-only-driving-time-secret-not-a-real-credential";
process.env.CORE_DRIVING_TIME_STATUS_URL = `https://core.test.invalid${path}`;
test("v1 proof is shared with Core and rejects altered, malformed or expired requests", () => {
  const now = Date.now(), timestamp = String(now);
  const signature = createHmac("sha256", process.env.DRIVING_TIME_SYNC_SECRET!)
    .update(["v1", "POST", path, timestamp, id].join("\n")).digest("hex");
  assert.equal(dutyProof(path, id, timestamp), signature);
  assert.equal(verifyDutyProof(path, id, timestamp, signature, now), true);
  assert.equal(verifyDutyProof(path, id, timestamp, signature, now + 30_001), false);
  assert.equal(verifyDutyProof(path + "/x", id, timestamp, signature, now), false);
  assert.equal(verifyDutyProof(path, "a".repeat(24), timestamp, signature, now), false);
  assert.equal(verifyDutyProof(path, id, timestamp, "xx", now), false);
});
test("peer URLs require secure transport", () => {
  process.env.CORE_DRIVING_TIME_STATUS_URL = "http://public.test.invalid/unsafe";
  assert.throws(() => coreDutyUrl());
  process.env.CORE_DRIVING_TIME_STATUS_URL = `https://core.test.invalid${path}`;
});
test("Core unavailable, invalid or blocked responses never permit an offer", async () => {
  const original = globalThis.fetch;
  try {
    for (const blocked of [false, true]) {
      globalThis.fetch = async (_url, init) => {
        assert.deepEqual(JSON.parse(String(init?.body)), { driverId: id });
        return Response.json({ protocolVersion: 1, driverId: id,
          data: { blocked, mtaDocumentsAllowed:true, serverTime: new Date().toISOString() } });
      };
      assert.equal((await readCombinedDuty(id)).blocked, blocked);
    }
    for (const payload of [{}, { protocolVersion: 1, driverId: "a".repeat(24),
      data: { blocked: false, serverTime: new Date().toISOString() } }]) {
      globalThis.fetch = async () => Response.json(payload);
      await assert.rejects(readCombinedDuty(id));
    }
    for (const blocked of [true, null]) {
      globalThis.fetch = async () => blocked === null ? new Response("", { status: 503 })
        : Response.json({ protocolVersion: 1, driverId: id,
          data: { blocked: true, mtaDocumentsAllowed:true, serverTime: new Date().toISOString() } });
      let status: unknown;
      const res: any = { status(code: number) { status = code; return this; }, json() {} };
      assert.equal(await dutyAllowsRoute(res, id), false);
      assert.equal(status, blocked === null ? 503 : 403);
    }
  } finally { globalThis.fetch = original; }
});
test("provisional and renewal-restricted documents reject MTA even with hours remaining", async () => {
  const original=globalThis.fetch;
  try {
    globalThis.fetch=async()=>Response.json({protocolVersion:1,driverId:id,
      data:{blocked:false,mtaDocumentsAllowed:false,serverTime:new Date().toISOString()}});
    assert.equal((await readCombinedDuty(id)).blocked,true);
  } finally {globalThis.fetch=original;}
});
