-- Additive migration. Apply to the existing MTA database before deploying code.
-- No historical start times are fabricated; see DRIVING_TIME.md for cutover checks.
BEGIN;
ALTER TABLE mta_drivers ADD COLUMN IF NOT EXISTS duty_offline_since timestamptz;
UPDATE mta_drivers SET duty_offline_since = clock_timestamp()
WHERE NOT is_online AND duty_offline_since IS NULL;

CREATE TABLE IF NOT EXISTS mta_passenger_intervals (
  trip_id integer PRIMARY KEY,
  driver_id text NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  driver_name text,
  license_plate text,
  tlc_license_number text,
  CONSTRAINT mta_duty_positive CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE INDEX IF NOT EXISTS mta_duty_driver_time ON mta_passenger_intervals(driver_id, started_at);
-- Refuse an unsafe cutover instead of stranding already occupied legacy trips.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM mta_trips t
    WHERE (t.status = 'trip_started' OR
      (t.status = 'trip_completed' AND t.updated_at >= now() - interval '24 hours'))
      AND NOT EXISTS (SELECT 1 FROM mta_passenger_intervals i WHERE i.trip_id = t.id)
  ) THEN
    RAISE EXCEPTION 'Reconcile historical passenger intervals before enabling driving-time enforcement';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION at_duty_availability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.duty_offline_since := CASE WHEN NEW.is_online THEN NULL ELSE clock_timestamp() END;
  ELSIF NEW.is_online IS DISTINCT FROM OLD.is_online THEN
    NEW.duty_offline_since := CASE WHEN NEW.is_online THEN NULL ELSE clock_timestamp() END;
  ELSE
    NEW.duty_offline_since := OLD.duty_offline_since;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS at_duty_availability ON mta_drivers;
CREATE TRIGGER at_duty_availability BEFORE INSERT OR UPDATE ON mta_drivers
FOR EACH ROW EXECUTE FUNCTION at_duty_availability();

CREATE OR REPLACE FUNCTION at_duty_passenger_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'trip_started' THEN
    IF NEW.assigned_driver_id IS DISTINCT FROM OLD.assigned_driver_id THEN
      RAISE EXCEPTION 'Cannot reassign an occupied trip';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NEW.status NOT IN ('trip_completed', 'cancelled') THEN
        RAISE EXCEPTION 'Occupied trip must finish or cancel';
      END IF;
      UPDATE mta_passenger_intervals SET ended_at = clock_timestamp()
      WHERE trip_id = OLD.id AND driver_id = OLD.assigned_driver_id AND ended_at IS NULL;
      IF NOT FOUND THEN RAISE EXCEPTION 'Passenger start time requires historical reconciliation'; END IF;
    END IF;
  END IF;
  IF NEW.status = 'trip_started' THEN
    IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
      IF NEW.assigned_driver_id IS NULL OR NEW.assigned_driver_id = '' THEN
        RAISE EXCEPTION 'Passenger trip requires a driver';
      END IF;
      INSERT INTO mta_passenger_intervals(trip_id, driver_id, started_at,
        driver_name, license_plate, tlc_license_number)
      SELECT NEW.id, NEW.assigned_driver_id, clock_timestamp(), NEW.assigned_driver_name,
        d.license_plate, d.tlc_license_number
      FROM (SELECT 1) AS placeholder LEFT JOIN mta_drivers d
        ON d.external_driver_id = NEW.assigned_driver_id;
      -- A duplicate start fails, rather than resetting the original timestamp.
    END IF;
  ELSIF NEW.status = 'trip_completed' AND
    (TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status) THEN
    IF NOT EXISTS (SELECT 1 FROM mta_passenger_intervals WHERE trip_id = NEW.id) THEN
      RAISE EXCEPTION 'Completed trip requires a recorded passenger interval';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS at_duty_passenger_time ON mta_trips;
CREATE TRIGGER at_duty_passenger_time BEFORE INSERT OR UPDATE ON mta_trips
FOR EACH ROW EXECUTE FUNCTION at_duty_passenger_time();
COMMIT;
