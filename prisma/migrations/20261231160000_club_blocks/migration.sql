BEGIN; SET LOCAL lock_timeout='5s';
-- Clubs a person has blocked: hidden from their discovery, and their announcements are not
-- delivered (actions/club-blocks.ts). Additive only: no existing table, trigger, grant or row is
-- changed. Rows are written and read by the server for their owner; the browser never reads them.
CREATE TABLE "ClubBlock" (
 "userId" TEXT NOT NULL,
 "clubId" TEXT NOT NULL,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "ClubBlock_pkey" PRIMARY KEY ("userId", "clubId")
);
CREATE INDEX "ClubBlock_clubId_idx" ON "ClubBlock"("clubId");
ALTER TABLE "ClubBlock" ADD CONSTRAINT "ClubBlock_userId_fkey"
 FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ClubBlock" ADD CONSTRAINT "ClubBlock_clubId_fkey"
 FOREIGN KEY ("clubId") REFERENCES "Club"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ClubBlock" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "ClubBlock" FROM PUBLIC;
DO $runtime$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
  EXECUTE format('REVOKE ALL ON "ClubBlock" FROM %I',r);
 END IF; END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='outclass_production_app') THEN
  GRANT SELECT,INSERT,DELETE ON "ClubBlock" TO outclass_production_app;
  CREATE POLICY club_block_runtime_read ON "ClubBlock" FOR SELECT TO outclass_production_app USING (true);
  CREATE POLICY club_block_runtime_insert ON "ClubBlock" FOR INSERT TO outclass_production_app WITH CHECK (true);
  CREATE POLICY club_block_runtime_delete ON "ClubBlock" FOR DELETE TO outclass_production_app USING (true);
 END IF;
END $runtime$;
COMMIT;
