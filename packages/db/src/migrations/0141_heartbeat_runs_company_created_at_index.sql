-- paperclip:migration-compat requires_staging: local single-instance deployment (paperclip-btcaaaaa-main, embedded Postgres, loopback-only); upgrade is applied during a controlled service-stop window so the previous release never runs concurrently with this migration and no concurrent writers exist
CREATE INDEX IF NOT EXISTS "heartbeat_runs_company_created_at_desc_idx"
  ON "heartbeat_runs" USING btree ("company_id", "created_at" DESC);
