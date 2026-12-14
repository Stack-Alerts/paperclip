-- paperclip:migration-compat requires_staging: local single-instance deployment (paperclip-btcaaaaa-main, embedded Postgres, loopback-only); upgrade is applied during a controlled service-stop window so the previous release never runs concurrently with this migration and no concurrent writers exist
DROP INDEX "account_issuer_account_id_uq";--> statement-breakpoint
ALTER TABLE "account" ALTER COLUMN "issuer" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "account_provider_account_id_uq" ON "account" USING btree ("provider_id","account_id");