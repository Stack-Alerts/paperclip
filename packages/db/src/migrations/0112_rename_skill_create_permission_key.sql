-- paperclip:migration-compat requires_staging: local single-instance deployment (paperclip-btcaaaaa-main, embedded Postgres, loopback-only); upgrade is applied during a controlled service-stop window so the previous release never runs concurrently with this migration and no concurrent writers exist
INSERT INTO "principal_permission_grants" (
  "company_id",
  "principal_type",
  "principal_id",
  "permission_key",
  "scope",
  "granted_by_user_id",
  "created_at",
  "updated_at"
)
SELECT
  "company_id",
  "principal_type",
  "principal_id",
  'skills:create',
  "scope",
  "granted_by_user_id",
  "created_at",
  now()
FROM "principal_permission_grants"
WHERE "permission_key" = 'skill:create'
ON CONFLICT (
  "company_id",
  "principal_type",
  "principal_id",
  "permission_key"
) DO NOTHING;

DELETE FROM "principal_permission_grants"
WHERE "permission_key" = 'skill:create';
