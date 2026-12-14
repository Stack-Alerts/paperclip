-- paperclip:migration-compat requires_staging: local single-instance deployment (paperclip-btcaaaaa-main, embedded Postgres, loopback-only); upgrade is applied during a controlled service-stop window so the previous release never runs concurrently with this migration and no concurrent writers exist
CREATE INDEX IF NOT EXISTS "issue_create_idempotency_keys_company_created_at_idx"
  ON "issue_create_idempotency_keys" USING btree ("company_id", "created_at");
