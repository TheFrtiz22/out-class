-- RSVPs imported from another sign-up list (actions/rsvp-sheet.ts): a leader with "rsvps.import" uploads a
-- CSV of people who RSVP'd somewhere else (a Google Form, Partiful). Owner decision (Dec 29): an imported
-- RSVP counts only on the club's side. It is in the club's RSVP list, headcount, capacity and export,
-- marked imported, but never in the student's calendar feed or in club emails to people who RSVP'd, so a
-- separate table and not EventRsvp. One row per person per event; a person never has both: if they RSVP
-- in OutClass themselves, their own RSVP replaces this row in the same transaction (seat kept).
-- Rows are deleted when a leader removes one, when the student RSVPs themselves, when the event or
-- the student's account is deleted (ON DELETE CASCADE). If the importer's account is deleted, the row
-- stays with importedById NULL. The audit log keeps who imported and removed what.
-- Additive only: one new table. No existing table, trigger, grant, policy or row changes.
-- Server-only: RLS on, no browser-role access, and only the bounded runtime role with explicit
-- policies (same posture as 20261221120000_imported_applications), here with DELETE.
-- Locks: the foreign keys take SHARE ROW EXCLUSIVE on "Event" and "User" for an instant (the new table
-- is empty); lock_timeout caps any wait at 5 s, and on timeout nothing changes. Apply before deploying the
-- code that uses it. Rollback: revert the code first, then (SET lock_timeout = '5s') DROP TABLE
-- "ImportedEventRsvp". Once clubs have imported RSVPs, that drop loses them: export first.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "ImportedEventRsvp" (
 "eventId" TEXT NOT NULL,
 "userId" TEXT NOT NULL,
 "importedById" TEXT,
 "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "fileHash" TEXT NOT NULL,
 CONSTRAINT "ImportedEventRsvp_pkey" PRIMARY KEY ("eventId", "userId"),
 CONSTRAINT "ImportedEventRsvp_fileHash_sha256" CHECK ("fileHash" ~ '^[a-f0-9]{64}$')
);
CREATE INDEX "ImportedEventRsvp_userId_idx" ON "ImportedEventRsvp"("userId");
CREATE INDEX "ImportedEventRsvp_importedById_idx" ON "ImportedEventRsvp"("importedById");
ALTER TABLE "ImportedEventRsvp" ADD CONSTRAINT "ImportedEventRsvp_eventId_fkey"
 FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ImportedEventRsvp" ADD CONSTRAINT "ImportedEventRsvp_userId_fkey"
 FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ImportedEventRsvp" ADD CONSTRAINT "ImportedEventRsvp_importedById_fkey"
 FOREIGN KEY ("importedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ImportedEventRsvp" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "ImportedEventRsvp" FROM PUBLIC;
DO $runtime$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
  EXECUTE format('REVOKE ALL ON "ImportedEventRsvp" FROM %I',r);
 END IF; END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='outclass_production_app') THEN
  GRANT SELECT,INSERT,DELETE ON "ImportedEventRsvp" TO outclass_production_app;
  CREATE POLICY imported_event_rsvp_runtime_read ON "ImportedEventRsvp" FOR SELECT TO outclass_production_app USING (true);
  CREATE POLICY imported_event_rsvp_runtime_insert ON "ImportedEventRsvp" FOR INSERT TO outclass_production_app WITH CHECK (true);
  CREATE POLICY imported_event_rsvp_runtime_delete ON "ImportedEventRsvp" FOR DELETE TO outclass_production_app USING (true);
 END IF;
END $runtime$;
COMMIT;
