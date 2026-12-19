-- Interview schedule import (actions/interview-schedule.ts): a leader with "interviews.import"
-- uploads interview times scheduled outside OutClass. The file waits here as PENDING, booking
-- nothing and telling no one, until someone with the same permission presses Approve new times;
-- the bookings are made then (and applicants get the usual booking notice from the existing
-- InterviewBooking trigger). At most one pending upload per club; a new upload replaces it.
-- The stored file is cleared once it is approved or discarded; its hash stays for the audit.
-- Additive only: one new table. No existing table, trigger, grant, policy or row changes.
-- Server-only: RLS on, no browser-role access, and only the bounded runtime role with explicit
-- policies (same posture as 20261118120000_meeting_check_in_pass). No DELETE: rows are kept.
-- Locks: the foreign keys take SHARE ROW EXCLUSIVE on "Club" and "User" for an instant (the new
-- table is empty); lock_timeout caps any wait at 5 s, and on timeout nothing changes.
-- Apply before deploying the code that uses it. Rollback: revert the code first, then
-- DROP TABLE "InterviewScheduleImport".
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "InterviewScheduleImport" (
 "id" TEXT NOT NULL,
 "clubId" TEXT NOT NULL,
 "status" TEXT NOT NULL DEFAULT 'PENDING',
 "filename" TEXT NOT NULL,
 "fileHash" TEXT NOT NULL,
 "csv" TEXT,
 "uploadedById" TEXT NOT NULL,
 "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "decidedById" TEXT,
 "decidedAt" TIMESTAMP(3),
 CONSTRAINT "InterviewScheduleImport_pkey" PRIMARY KEY ("id"),
 CONSTRAINT "InterviewScheduleImport_status" CHECK ("status" IN ('PENDING', 'APPROVED', 'DISCARDED')),
 CONSTRAINT "InterviewScheduleImport_fileHash_sha256" CHECK ("fileHash" ~ '^[a-f0-9]{64}$'),
 CONSTRAINT "InterviewScheduleImport_filename_length" CHECK (char_length("filename") BETWEEN 1 AND 255),
 -- Same 1 MB cap as the upload itself.
 CONSTRAINT "InterviewScheduleImport_csv_size" CHECK ("csv" IS NULL OR octet_length("csv") <= 1048576),
 -- Pending rows hold the file and no decision; decided rows hold a decision and no file.
 CONSTRAINT "InterviewScheduleImport_state" CHECK (
   ("status" = 'PENDING' AND "csv" IS NOT NULL AND "decidedById" IS NULL AND "decidedAt" IS NULL)
   OR ("status" <> 'PENDING' AND "csv" IS NULL AND "decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL))
);
CREATE UNIQUE INDEX "InterviewScheduleImport_one_pending_per_club" ON "InterviewScheduleImport"("clubId") WHERE "status" = 'PENDING';
CREATE INDEX "InterviewScheduleImport_clubId_uploadedAt_idx" ON "InterviewScheduleImport"("clubId", "uploadedAt");
CREATE INDEX "InterviewScheduleImport_uploadedById_idx" ON "InterviewScheduleImport"("uploadedById");
CREATE INDEX "InterviewScheduleImport_decidedById_idx" ON "InterviewScheduleImport"("decidedById");
ALTER TABLE "InterviewScheduleImport" ADD CONSTRAINT "InterviewScheduleImport_clubId_fkey"
 FOREIGN KEY ("clubId") REFERENCES "Club"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InterviewScheduleImport" ADD CONSTRAINT "InterviewScheduleImport_uploadedById_fkey"
 FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InterviewScheduleImport" ADD CONSTRAINT "InterviewScheduleImport_decidedById_fkey"
 FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "InterviewScheduleImport" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "InterviewScheduleImport" FROM PUBLIC;
DO $runtime$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
  EXECUTE format('REVOKE ALL ON "InterviewScheduleImport" FROM %I',r);
 END IF; END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='outclass_production_app') THEN
  GRANT SELECT,INSERT,UPDATE ON "InterviewScheduleImport" TO outclass_production_app;
  CREATE POLICY interview_schedule_import_runtime_read ON "InterviewScheduleImport" FOR SELECT TO outclass_production_app USING (true);
  CREATE POLICY interview_schedule_import_runtime_insert ON "InterviewScheduleImport" FOR INSERT TO outclass_production_app WITH CHECK (true);
  CREATE POLICY interview_schedule_import_runtime_update ON "InterviewScheduleImport" FOR UPDATE TO outclass_production_app USING (true) WITH CHECK (true);
 END IF;
END $runtime$;
COMMIT;
