-- Migration: add match_retry_count to mta_trips
-- Run this against the production database before deploying the retry-queue feature.
-- Safe to run multiple times (idempotent via IF NOT EXISTS).

ALTER TABLE mta_trips
  ADD COLUMN IF NOT EXISTS match_retry_count INTEGER NOT NULL DEFAULT 0;
