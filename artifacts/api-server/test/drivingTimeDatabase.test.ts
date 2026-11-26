import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import express from "express";
import { dutyProof, HISTORY_PATH, WAYBILL_PATH } from "../src/services/mta/dutyProtocol.js";

test("PostgreSQL ledger, rest transitions, signed history and waybill", {
  skip: process.env.AT_DUTY_ISOLATED_DB !== "1",
}, async () => {
  assert.equal(process.env.NODE_ENV, "test");
  // Test runner supplies a new private database, never the deployment database.
  const { pool: databasePool } = await import("@workspace/db");
  const pool = await databasePool.connect();
  const migration = await readFile(new URL("../../../docs/migrations/driving-time.sql", import.meta.url), "utf8");
  const id = "1234567890abcdef12345678";
  const foreignId = "abcdef1234567890abcdef12";
  try {
    await pool.query(`
      CREATE TABLE mta_drivers (
        id serial PRIMARY KEY, external_driver_id text UNIQUE, name text,
        is_online boolean NOT NULL DEFAULT false, is_available boolean DEFAULT false,
        license_plate text, tlc_license_number text, active_trip_id integer,
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE mta_trips (
        id serial PRIMARY KEY, status text NOT NULL DEFAULT 'booked',
        assigned_driver_id text, assigned_driver_name text,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
        scheduled_time timestamptz, passenger_name text, pickup_address text, dropoff_address text
      );
    `);
    await pool.query(migration);
    await pool.query(`INSERT INTO mta_drivers(external_driver_id,name,license_plate,tlc_license_number)
      VALUES ($1,'Synthetic Driver','TEST-PLATE','TEST-TLC')`, [id]);
    const offline = (await pool.query("SELECT duty_offline_since FROM mta_drivers")).rows[0].duty_offline_since;
    assert.ok(offline instanceof Date);
    await pool.query("UPDATE mta_drivers SET name='Synthetic Driver Updated'");
    assert.equal((await pool.query("SELECT duty_offline_since FROM mta_drivers")).rows[0]
      .duty_offline_since.getTime(), offline.getTime());
    await pool.query("UPDATE mta_drivers SET is_online=true");
    assert.equal((await pool.query("SELECT duty_offline_since FROM mta_drivers")).rows[0].duty_offline_since, null);
    await pool.query("UPDATE mta_drivers SET is_online=false");
    assert.ok((await pool.query("SELECT duty_offline_since FROM mta_drivers")).rows[0].duty_offline_since >= offline);
    await pool.query(`INSERT INTO mta_trips(id,assigned_driver_id,assigned_driver_name,passenger_name,
      pickup_address,dropoff_address) VALUES (100,$1,'Synthetic Driver','Synthetic Passenger','Test pickup','Test dropoff')`, [id]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM mta_passenger_intervals")).rows[0].n, 0);
    await pool.query("UPDATE mta_trips SET status='driver_arrived' WHERE id=100");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM mta_passenger_intervals")).rows[0].n, 0);
    await pool.query("UPDATE mta_trips SET status='trip_started' WHERE id=100");
    const start = (await pool.query("SELECT * FROM mta_passenger_intervals WHERE trip_id=100")).rows[0];
    assert.equal(start.driver_id, id);
    assert.equal(start.license_plate, "TEST-PLATE");
    await pool.query("UPDATE mta_trips SET status='trip_started' WHERE id=100");
    assert.equal((await pool.query("SELECT started_at FROM mta_passenger_intervals WHERE trip_id=100"))
      .rows[0].started_at.getTime(), start.started_at.getTime());
    await assert.rejects(pool.query("UPDATE mta_trips SET assigned_driver_id=$1 WHERE id=100", [foreignId]));
    await assert.rejects(pool.query("UPDATE mta_trips SET status='driver_arrived' WHERE id=100"));
    await pool.query("BEGIN");
    await pool.query("UPDATE mta_trips SET status='trip_completed' WHERE id=100");
    await pool.query("ROLLBACK");
    assert.equal((await pool.query("SELECT ended_at FROM mta_passenger_intervals WHERE trip_id=100")).rows[0].ended_at, null);
    await pool.query("UPDATE mta_trips SET status='trip_completed' WHERE id=100");
    const end = (await pool.query("SELECT ended_at FROM mta_passenger_intervals WHERE trip_id=100")).rows[0].ended_at;
    assert.ok(end >= start.started_at);
    await pool.query("UPDATE mta_trips SET status='trip_completed' WHERE id=100");
    assert.equal((await pool.query("SELECT ended_at FROM mta_passenger_intervals WHERE trip_id=100"))
      .rows[0].ended_at.getTime(), end.getTime());
    await assert.rejects(pool.query("UPDATE mta_trips SET status='trip_started' WHERE id=100"));
    await pool.query("INSERT INTO mta_trips(id,assigned_driver_id) VALUES (101,$1)", [id]);
    await pool.query("UPDATE mta_trips SET status='cancelled' WHERE id=101");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM mta_passenger_intervals")).rows[0].n, 1);
    await pool.query("INSERT INTO mta_trips(id,assigned_driver_id) VALUES (102,$1)", [id]);
    await pool.query("UPDATE mta_trips SET status='trip_started' WHERE id=102");
    await pool.query("UPDATE mta_trips SET status='cancelled' WHERE id=102");
    assert.ok((await pool.query("SELECT ended_at FROM mta_passenger_intervals WHERE trip_id=102")).rows[0].ended_at);
    await assert.rejects(pool.query("INSERT INTO mta_trips(status,assigned_driver_id) VALUES ('trip_completed',$1)", [id]));
    const { default: router } = await import("../src/routes/mta/drivingTime.js");
    const app = express(); app.use(express.json()); app.use("/api", router);
    const server = app.listen(0, "localhost");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    process.env.DRIVING_TIME_SYNC_SECRET = "test-only-driving-time-secret-not-a-real-credential";
    const request = async (path: string, driverId = id, signed = true) => {
      const timestamp = String(Date.now());
      return fetch(`http://localhost:${port}${path}`, {
        method: "POST", headers: { "Content-Type": "application/json",
          ...(signed ? { "X-AT-Duty-Time": timestamp,
            "X-AT-Duty-Signature": dutyProof(path, driverId, timestamp) } : {}) },
        body: JSON.stringify({ driverId }),
      });
    };
    try {
      assert.equal((await request(HISTORY_PATH, id, false)).status, 401);
      const history = await (await request(HISTORY_PATH)).json();
      assert.equal(history.trips.length, 2);
      assert.equal(history.registered, true);
      assert.equal(history.online, false);
      assert.equal(history.hasAcceptedTrip, false);
      assert.ok(history.offlineSince);
      assert.ok(history.trips.every((t: any) => t.timeline.length === 2));
      assert.equal((await (await request(HISTORY_PATH, foreignId)).json()).trips.length, 0);
      await pool.query("UPDATE mta_drivers SET active_trip_id=101");
      assert.equal((await (await request(HISTORY_PATH)).json()).hasAcceptedTrip, false);
      await pool.query("UPDATE mta_trips SET status='booked' WHERE id=101");
      assert.equal((await (await request(HISTORY_PATH)).json()).hasAcceptedTrip, true);
      await pool.query("UPDATE mta_drivers SET active_trip_id=NULL");
      await pool.query("UPDATE mta_trips SET status='cancelled' WHERE id=101");
      const waybill = await (await request(WAYBILL_PATH)).json();
      assert.equal(waybill.trips[0].confirmedDriver.vehicleDetail.plateNo, "TEST-PLATE");
      assert.equal(JSON.stringify(waybill).includes("passengerPhone"), false);
      // Accounting remains even if the operational trip is removed.
      await pool.query("DELETE FROM mta_trips WHERE id=100");
      assert.equal((await (await request(HISTORY_PATH)).json()).trips.length, 2);
      // Simulate a legacy occupied record: the API must refuse, not return a free budget.
      await pool.query("ALTER TABLE mta_trips DISABLE TRIGGER at_duty_passenger_time");
      await pool.query("INSERT INTO mta_trips(id,status,assigned_driver_id) VALUES (103,'trip_started',$1)", [id]);
      await pool.query("ALTER TABLE mta_trips ENABLE TRIGGER at_duty_passenger_time");
      assert.equal((await request(HISTORY_PATH)).status, 503);
      await assert.rejects(pool.query(migration), /Reconcile historical/);
      await pool.query("ROLLBACK");
    } finally { await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); }
  } finally { pool.release(); await databasePool.end(); }
});
