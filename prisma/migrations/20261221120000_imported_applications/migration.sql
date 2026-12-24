-- Applicants imported from another form (actions/applicant-import.ts): a leader with "applicants.import"
-- uploads a CSV of applications collected outside OutClass (e.g. Google Forms). Each row waits here,
-- tied only to the email it was submitted with, because Application.studentId is required and every
-- pipeline, notification, interview and decision path relies on it. Leaders may read the answers and
-- leave one score and note; nothing else happens until the student claims it. Claim emails go out only
-- when a leader presses Send, through the invitation-delivery cron. The student signs in with that same
-- email, reviews the answers and confirms: the server creates their Application through the existing
-- save path and records it here. Rows are never deleted: withdrawn rows stay for the audit. When a
-- student deletes their account, every row tied to them or their email becomes ERASED: email, name and
-- answers are replaced, and only the club's own score and note remain (utils/account-deletion.ts).
-- Additive only: one new table. No existing table, trigger, grant, policy or row changes.
-- Server-only: RLS on, no browser-role access, and only the bounded runtime role with explicit
-- policies (same posture as 20261219120000_interview_schedule_imports). No DELETE.
-- Locks: the foreign keys take SHARE ROW EXCLUSIVE on "Club", "PipelineRound", "User" and
-- "Application" for an instant (the new table is empty); lock_timeout caps any wait at 5 s, and on
-- timeout nothing changes. Apply before deploying the code that uses it. Rollback: revert the code
-- first, then (SET lock_timeout = '5s') DROP TABLE "ImportedApplication". Once clubs have imported
-- applicants, that drop loses their unclaimed applications, scores and these audit rows: export first.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "ImportedApplication" (
 "id" TEXT NOT NULL,
 "clubId" TEXT NOT NULL,
 "roundId" TEXT NOT NULL,
 "email" TEXT NOT NULL,
 "name" TEXT NOT NULL DEFAULT '',
 "answers" JSONB NOT NULL DEFAULT '[]',
 "extraAnswers" JSONB NOT NULL DEFAULT '[]',
 "submittedAt" TIMESTAMP(3),
 "fileHash" TEXT NOT NULL,
 "importedById" TEXT NOT NULL,
 "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "status" TEXT NOT NULL DEFAULT 'PENDING',
 "revision" INTEGER NOT NULL DEFAULT 1,
 "score" INTEGER,
 "note" TEXT,
 "scoredById" TEXT,
 "scoredAt" TIMESTAMP(3),
 "emailStatus" TEXT NOT NULL DEFAULT 'NONE',
 "emailRequestedById" TEXT,
 "emailSendCount" INTEGER NOT NULL DEFAULT 0,
 "emailAttemptCount" INTEGER NOT NULL DEFAULT 0,
 "emailNextAttemptAt" TIMESTAMP(3),
 "lastEmailSentAt" TIMESTAMP(3),
 "claimedUserId" TEXT,
 "claimedAt" TIMESTAMP(3),
 "applicationId" TEXT,
 "closedById" TEXT,
 "closedAt" TIMESTAMP(3),
 CONSTRAINT "ImportedApplication_pkey" PRIMARY KEY ("id"),
 CONSTRAINT "ImportedApplication_status" CHECK ("status" IN ('PENDING', 'CLAIMED', 'ALREADY_APPLIED', 'WITHDRAWN', 'ERASED')),
 CONSTRAINT "ImportedApplication_emailStatus" CHECK ("emailStatus" IN ('NONE', 'QUEUED', 'SENT', 'FAILED')),
 CONSTRAINT "ImportedApplication_email_shape" CHECK ("email" = lower("email") AND char_length("email") BETWEEN 3 AND 320 AND position('@' in "email") > 1),
 CONSTRAINT "ImportedApplication_name_length" CHECK (char_length("name") <= 200),
 CONSTRAINT "ImportedApplication_fileHash_sha256" CHECK ("fileHash" ~ '^[a-f0-9]{64}$'),
 -- Same 1 MB cap as the uploaded sheet, per row.
 CONSTRAINT "ImportedApplication_answers_size" CHECK (jsonb_typeof("answers") = 'array' AND jsonb_typeof("extraAnswers") = 'array'
   AND octet_length("answers"::text) + octet_length("extraAnswers"::text) <= 1048576),
 CONSTRAINT "ImportedApplication_score_range" CHECK ("score" IS NULL OR "score" BETWEEN 1 AND 10),
 CONSTRAINT "ImportedApplication_note_length" CHECK ("note" IS NULL OR char_length("note") <= 3000),
 CONSTRAINT "ImportedApplication_scored" CHECK (("score" IS NULL AND "note" IS NULL) = ("scoredById" IS NULL) AND ("scoredById" IS NULL) = ("scoredAt" IS NULL)),
 CONSTRAINT "ImportedApplication_counts" CHECK ("revision" >= 1 AND "emailSendCount" >= 0 AND "emailAttemptCount" >= 0),
 -- A queued email has a due time; a sent email has a send time.
 CONSTRAINT "ImportedApplication_email_state" CHECK (("emailStatus" = 'QUEUED') = ("emailNextAttemptAt" IS NOT NULL AND "emailRequestedById" IS NOT NULL)
   AND ("emailStatus" <> 'SENT' OR "lastEmailSentAt" IS NOT NULL)),
 -- Pending rows are open; claimed and already-applied rows name the student and their application;
 -- withdrawn rows name who closed them. Only pending rows can have an email queued. A claimed row's
-- applicationId may become NULL if that application is later deleted (ON DELETE SET NULL).
 CONSTRAINT "ImportedApplication_state" CHECK (
   ("status" = 'PENDING' AND "claimedUserId" IS NULL AND "claimedAt" IS NULL AND "applicationId" IS NULL AND "closedById" IS NULL AND "closedAt" IS NULL)
   OR ("status" IN ('CLAIMED', 'ALREADY_APPLIED') AND "claimedUserId" IS NOT NULL AND "claimedAt" IS NOT NULL AND "closedById" IS NULL AND "closedAt" IS NULL)
   OR ("status" = 'WITHDRAWN' AND "claimedUserId" IS NULL AND "claimedAt" IS NULL AND "applicationId" IS NULL AND "closedById" IS NOT NULL AND "closedAt" IS NOT NULL)
   OR ("status" = 'ERASED' AND "claimedUserId" IS NULL AND "applicationId" IS NULL AND "name" = '' AND "answers" = '[]'::jsonb AND "extraAnswers" = '[]'::jsonb
       AND "email" = 'erased+' || "id" || '@outclass.invalid')),
 CONSTRAINT "ImportedApplication_queue_open_only" CHECK ("emailStatus" <> 'QUEUED' OR "status" = 'PENDING')
);
-- One open import per person per club: a second upload of the same email updates nothing and is reported.
CREATE UNIQUE INDEX "ImportedApplication_one_pending_per_email" ON "ImportedApplication"("clubId", "email") WHERE "status" = 'PENDING';
-- A claim creates one application; an "already applied" row points at the student's existing one, which
-- several imports may share.
CREATE UNIQUE INDEX "ImportedApplication_claimed_applicationId" ON "ImportedApplication"("applicationId") WHERE "status" = 'CLAIMED';
CREATE INDEX "ImportedApplication_applicationId_idx" ON "ImportedApplication"("applicationId");
CREATE INDEX "ImportedApplication_clubId_status_importedAt_idx" ON "ImportedApplication"("clubId", "status", "importedAt");
CREATE INDEX "ImportedApplication_email_status_idx" ON "ImportedApplication"("email", "status");
CREATE INDEX "ImportedApplication_email_queue_idx" ON "ImportedApplication"("emailNextAttemptAt") WHERE "emailStatus" = 'QUEUED';
CREATE INDEX "ImportedApplication_roundId_idx" ON "ImportedApplication"("roundId");
CREATE INDEX "ImportedApplication_importedById_idx" ON "ImportedApplication"("importedById");
CREATE INDEX "ImportedApplication_scoredById_idx" ON "ImportedApplication"("scoredById");
CREATE INDEX "ImportedApplication_emailRequestedById_idx" ON "ImportedApplication"("emailRequestedById");
CREATE INDEX "ImportedApplication_claimedUserId_idx" ON "ImportedApplication"("claimedUserId");
CREATE INDEX "ImportedApplication_closedById_idx" ON "ImportedApplication"("closedById");
ALTER TABLE "ImportedApplication" ADD CONSTRAINT "ImportedApplication_clubId_fkey"
 FOREIGN KEY ("clubId") REFERENCES "Club"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- RESTRICT: a round holding imports is archived, not deleted (actions/club-settings.ts counts them).
ALTER TABLE "ImportedApplication" ADD CONSTRAINT "ImportedApplication_roundId_fkey"
 FOREIGN KEY ("roundId") REFERENCES "PipelineRound"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportedApplication" ADD CONSTRAINT "ImportedApplication_importedById_fkey"
 FOREIGN KEY ("importedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportedApplication" ADD CONSTRAINT "ImportedApplication_scoredById_fkey"
 FOREIGN KEY ("scoredById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportedApplication" ADD CONSTRAINT "ImportedApplication_emailRequestedById_fkey"
 FOREIGN KEY ("emailRequestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportedApplication" ADD CONSTRAINT "ImportedApplication_claimedUserId_fkey"
 FOREIGN KEY ("claimedUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportedApplication" ADD CONSTRAINT "ImportedApplication_closedById_fkey"
 FOREIGN KEY ("closedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportedApplication" ADD CONSTRAINT "ImportedApplication_applicationId_fkey"
 FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ImportedApplication" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "ImportedApplication" FROM PUBLIC;
DO $runtime$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
  EXECUTE format('REVOKE ALL ON "ImportedApplication" FROM %I',r);
 END IF; END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='outclass_production_app') THEN
  GRANT SELECT,INSERT,UPDATE ON "ImportedApplication" TO outclass_production_app;
  CREATE POLICY imported_application_runtime_read ON "ImportedApplication" FOR SELECT TO outclass_production_app USING (true);
  CREATE POLICY imported_application_runtime_insert ON "ImportedApplication" FOR INSERT TO outclass_production_app WITH CHECK (true);
  CREATE POLICY imported_application_runtime_update ON "ImportedApplication" FOR UPDATE TO outclass_production_app USING (true) WITH CHECK (true);
 END IF;
END $runtime$;
COMMIT;
