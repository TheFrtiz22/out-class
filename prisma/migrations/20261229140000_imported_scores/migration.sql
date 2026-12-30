-- Reviewer scores and interview results imported from a spreadsheet (actions/score-import.ts): a leader the
-- president gave "scores.import", who can already read other reviewers' scores, uploads a sheet for one
-- round. Owner decisions (Dec 29): an imported score counts in the applicant's round average, labelled
-- imported; its reviewer is matched to a club member when the sheet's email or computing ID fits one,
-- otherwise kept as written; interview results keep their notes; scores are converted to /10 from the
-- scale the leader picked (5, 10 or 100). It is never a member's own "Evaluation", so reviewer progress,
-- assignments and "submit your own review first" are unchanged. One score per reviewer per applicant per
-- round. Rows are deleted when a leader removes one, or with their applicant's application or club
-- (CASCADE). A reviewer member who is removed, or an importer whose account is deleted, leaves the row
-- with that link NULL (the written name stays). The audit log keeps who imported and removed what.
-- Additive only: one new table. No existing table, trigger, grant, policy or row changes.
-- Server-only: RLS on, no browser-role access, and only the bounded runtime role with explicit
-- policies (same posture as 20261221120000_imported_applications), SELECT/INSERT/DELETE, no UPDATE.
-- Locks: the foreign keys take SHARE ROW EXCLUSIVE on "Club", "Application", "PipelineRound",
-- "ClubMember" and "User" for an instant (the new table is empty); lock_timeout caps any wait at 5 s, and
-- on timeout nothing changes. Apply before deploying the code that uses it. Rollback: revert the code
-- first, then (SET lock_timeout = '5s') DROP TABLE "ImportedScore". Once clubs have imported scores,
-- that drop loses them: export first.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "ImportedScore" (
 "id" TEXT NOT NULL,
 "clubId" TEXT NOT NULL,
 "applicationId" TEXT NOT NULL,
 "roundId" TEXT NOT NULL,
 "kind" TEXT NOT NULL,
 "reviewerMemberId" TEXT,
 "reviewerName" TEXT NOT NULL,
 "reviewerKey" TEXT NOT NULL,
 "score" DOUBLE PRECISION NOT NULL,
 "originalScore" DOUBLE PRECISION NOT NULL,
 "scale" INTEGER NOT NULL,
 "finalThoughts" TEXT,
 "applicantQuestions" TEXT,
 "notes" TEXT,
 "fileHash" TEXT NOT NULL,
 "importedById" TEXT,
 "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "ImportedScore_pkey" PRIMARY KEY ("id"),
 CONSTRAINT "ImportedScore_kind" CHECK ("kind" IN ('REVIEW', 'INTERVIEW')),
 -- The same 1–10 range a submitted review must have (lib/interview-review-summary.ts), after conversion.
 CONSTRAINT "ImportedScore_score_range" CHECK ("score" >= 1 AND "score" <= 10),
 CONSTRAINT "ImportedScore_scale" CHECK ("scale" IN (5, 10, 100)),
 CONSTRAINT "ImportedScore_converted" CHECK ("originalScore" >= 0 AND abs("score" - "originalScore" * 10.0 / "scale") < 0.0001),
 CONSTRAINT "ImportedScore_reviewer" CHECK (char_length("reviewerName") BETWEEN 1 AND 200 AND char_length("reviewerKey") BETWEEN 1 AND 200 AND "reviewerKey" = lower("reviewerKey")),
 -- Notes come only with interview results, each as long as an interview note may be.
 CONSTRAINT "ImportedScore_notes" CHECK (("kind" = 'INTERVIEW' OR ("finalThoughts" IS NULL AND "applicantQuestions" IS NULL AND "notes" IS NULL))
   AND coalesce(char_length("finalThoughts"), 0) <= 10000 AND coalesce(char_length("applicantQuestions"), 0) <= 10000 AND coalesce(char_length("notes"), 0) <= 10000),
 CONSTRAINT "ImportedScore_fileHash_sha256" CHECK ("fileHash" ~ '^[a-f0-9]{64}$')
);
CREATE UNIQUE INDEX "ImportedScore_applicationId_roundId_reviewerKey_key" ON "ImportedScore"("applicationId", "roundId", "reviewerKey");
CREATE INDEX "ImportedScore_clubId_roundId_idx" ON "ImportedScore"("clubId", "roundId");
CREATE INDEX "ImportedScore_roundId_idx" ON "ImportedScore"("roundId");
CREATE INDEX "ImportedScore_reviewerMemberId_idx" ON "ImportedScore"("reviewerMemberId");
CREATE INDEX "ImportedScore_importedById_idx" ON "ImportedScore"("importedById");
ALTER TABLE "ImportedScore" ADD CONSTRAINT "ImportedScore_clubId_fkey"
 FOREIGN KEY ("clubId") REFERENCES "Club"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ImportedScore" ADD CONSTRAINT "ImportedScore_applicationId_fkey"
 FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- RESTRICT, as for reviews: a round holding scores is archived, not deleted.
ALTER TABLE "ImportedScore" ADD CONSTRAINT "ImportedScore_roundId_fkey"
 FOREIGN KEY ("roundId") REFERENCES "PipelineRound"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportedScore" ADD CONSTRAINT "ImportedScore_reviewerMemberId_fkey"
 FOREIGN KEY ("reviewerMemberId") REFERENCES "ClubMember"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ImportedScore" ADD CONSTRAINT "ImportedScore_importedById_fkey"
 FOREIGN KEY ("importedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ImportedScore" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "ImportedScore" FROM PUBLIC;
DO $runtime$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
  EXECUTE format('REVOKE ALL ON "ImportedScore" FROM %I',r);
 END IF; END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='outclass_production_app') THEN
  GRANT SELECT,INSERT,DELETE ON "ImportedScore" TO outclass_production_app;
  CREATE POLICY imported_score_runtime_read ON "ImportedScore" FOR SELECT TO outclass_production_app USING (true);
  CREATE POLICY imported_score_runtime_insert ON "ImportedScore" FOR INSERT TO outclass_production_app WITH CHECK (true);
  CREATE POLICY imported_score_runtime_delete ON "ImportedScore" FOR DELETE TO outclass_production_app USING (true);
 END IF;
END $runtime$;
COMMIT;
