import { readFile } from "node:fs/promises";
import {
  SANDBOX_FLEET_KEY, SANDBOX_SHIFTS_KEY, SANDBOX_BINDINGS_KEY, validateSandboxFixtures,
} from "../src/services/mta/sentryV4Sandbox.js";

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("Usage: fixture-loader FILE.json [--apply]");
  const fixtures = validateSandboxFixtures(JSON.parse(await readFile(file, "utf8")));
  if (!process.argv.includes("--apply")) {
    console.log(`Valid synthetic sandbox fixtures: ${fixtures.fleet.length} vehicles, ${fixtures.shifts.length} shifts. No writes.`);
    return;
  }
  if (process.env["NODE_ENV"] === "production" || process.env["SENTRY_V4_CALLBACKS_MODE"] !== "sandbox") {
    throw new Error("Fixture writes require a development database and SENTRY_V4_CALLBACKS_MODE=sandbox");
  }
  const { sentryV4SandboxStore: store } = await import("../src/services/mta/sentryV4SandboxStore.js");
  const { pool } = await import("@workspace/db");
  try {
    await store.put(SANDBOX_FLEET_KEY, fixtures.fleet);
    await store.put(SANDBOX_SHIFTS_KEY, fixtures.shifts);
    await store.put(SANDBOX_BINDINGS_KEY, fixtures.bindings);
    console.log("Synthetic fleet and shifts saved in the isolated sandbox namespace. Live dispatch is unchanged.");
  } finally {
    await pool.end();
  }
}
main().catch(() => {
  // Never print SQL/connection errors or fixture contents (may contain PII).
  console.error("Fixture setup failed. Check the file, sandbox mode and development database.");
  process.exitCode = 1;
});
