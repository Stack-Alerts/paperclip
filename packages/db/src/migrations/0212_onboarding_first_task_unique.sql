-- paperclip:migration-compat requires_staging: local single-instance deployment (paperclip-btcaaaaa-main, embedded Postgres, loopback-only); upgrade is applied during a controlled service-stop window so the previous release never runs concurrently with this migration and no concurrent writers exist
CREATE UNIQUE INDEX IF NOT EXISTS "issues_onboarding_first_task_uq"
  ON "issues" USING btree ("company_id")
  WHERE "origin_kind" = 'onboarding_first_task';
