BEGIN;
SET LOCAL lock_timeout = '5s';
-- The IANA time zone each account reads times in (for example America/New_York). Additive and
-- nullable: existing rows keep NULL, and the app records the device's zone on the account's next
-- signed-in visit (actions/timezone.ts) and falls back to America/New_York until then.
-- Stored instants are unchanged. The CHECK only bounds the shape; the app validates the zone
-- against the runtime's IANA database. No backfill, grants, triggers or RLS change.
-- Rollback: ALTER TABLE "User" DROP COLUMN "timezone";
ALTER TABLE "User" ADD COLUMN "timezone" TEXT,
 ADD CONSTRAINT "User_timezone_shape" CHECK (
  "timezone" IS NULL OR "timezone" ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,99}$'
 );
COMMIT;
