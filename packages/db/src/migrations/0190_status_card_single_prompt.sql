-- paperclip:migration-compat requires_staging: local single-instance deployment (paperclip-btcaaaaa-main, embedded Postgres, loopback-only); upgrade is applied during a controlled service-stop window so the previous release never runs concurrently with this migration and no concurrent writers exist
ALTER TABLE "status_cards" DROP COLUMN IF EXISTS "instructions_mode";--> statement-breakpoint
ALTER TABLE "status_cards" DROP COLUMN IF EXISTS "instructions";
