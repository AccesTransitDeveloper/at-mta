-- Migration: add durable driver offer and trip ownership fields.
-- Safe to run multiple times; production schema changes are applied through
-- the standard Replit Publish flow.

ALTER TABLE mta_drivers
  ADD COLUMN IF NOT EXISTS active_offer_trip_id INTEGER,
  ADD COLUMN IF NOT EXISTS offer_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS active_trip_id INTEGER;