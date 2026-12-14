-- paperclip:migration-compat requires_staging: local single-instance deployment (paperclip-btcaaaaa-main, embedded Postgres, loopback-only); upgrade is applied during a controlled service-stop window so the previous release never runs concurrently with this migration and no concurrent writers exist
DELETE FROM "tool_profile_entries" AS "entry"
USING "tool_profiles" AS "profile"
WHERE "entry"."profile_id" = "profile"."id"
  AND "entry"."company_id" = "profile"."company_id"
  AND "entry"."selector_type" = 'connection'
  AND "entry"."effect" = 'include'
  AND "entry"."connection_id" IS NOT NULL
  AND "profile"."profile_key" = 'app:' || "entry"."connection_id"::text
  AND "profile"."metadata" ->> 'source' IN ('app_gallery_finish', 'tool_connection_install')
  AND "profile"."metadata" ->> 'connectionId' = "entry"."connection_id"::text;
