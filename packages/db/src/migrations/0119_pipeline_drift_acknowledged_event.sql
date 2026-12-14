-- paperclip:migration-compat requires_staging: local single-instance deployment (paperclip-btcaaaaa-main, embedded Postgres, loopback-only); upgrade is applied during a controlled service-stop window so the previous release never runs concurrently with this migration and no concurrent writers exist
-- Event-type constraint expansion is consolidated in 0121_pipeline_automation_retry_effects.sql.
-- Keep this journal entry as an idempotent placeholder for old branch-number upgrades.
ALTER TABLE "pipeline_case_events" DROP CONSTRAINT IF EXISTS "pipeline_case_events_0119_placeholder";
