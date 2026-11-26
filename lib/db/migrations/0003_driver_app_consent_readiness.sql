-- Migration: support authenticated driver-app consent and safe offer handling.
-- Idempotent dev migration source; production schema changes are applied
-- through the standard Replit Publish flow.

ALTER TABLE mta_drivers
  ADD COLUMN IF NOT EXISTS mta_consent_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS mta_consent_version TEXT,
  ADD COLUMN IF NOT EXISTS mta_consent_accepted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mta_consent_revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS core_docs_ready BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS core_docs_updated_at TIMESTAMPTZ;

ALTER TABLE mta_trips
  ADD COLUMN IF NOT EXISTS rejected_driver_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS partner_confirmation_status TEXT,
  ADD COLUMN IF NOT EXISTS partner_confirmation_attempted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS partner_confirmation_error TEXT;