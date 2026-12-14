-- paperclip:migration-compat requires_staging: local single-instance deployment (paperclip-btcaaaaa-main, embedded Postgres, loopback-only); upgrade is applied during a controlled service-stop window so the previous release never runs concurrently with this migration and no concurrent writers exist
-- Drop the two retired per-company settings. "brand_color" only tinted the
-- generated company icon, which now always derives its hue from the company
-- name, and "attachment_max_bytes" duplicated the deployment-level
-- PAPERCLIP_ATTACHMENT_MAX_BYTES cap that already bounds every upload. Both
-- columns lost their last reader when the settings were removed.
ALTER TABLE "companies" DROP COLUMN IF EXISTS "attachment_max_bytes";--> statement-breakpoint
ALTER TABLE "companies" DROP COLUMN IF EXISTS "brand_color";
