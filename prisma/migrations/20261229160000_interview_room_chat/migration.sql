BEGIN; SET LOCAL lock_timeout='5s';
-- Interviewer-only chat for one interview room (application + round + booked room
-- or manual panel). Temporary by design: the server deletes a room's messages when
-- everyone leaves or the whole panel has submitted, and a cron sweeps abandoned rooms.
-- Additive only: no existing table, trigger, grant or row is changed. The browser
-- never reads this table directly.
CREATE TABLE "InterviewChatMessage" (
 "id" TEXT NOT NULL,
 "sessionId" TEXT NOT NULL,
 "memberId" TEXT NOT NULL,
 "body" TEXT NOT NULL,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "InterviewChatMessage_pkey" PRIMARY KEY ("id"),
 CONSTRAINT "InterviewChatMessage_body" CHECK (char_length("body") BETWEEN 1 AND 1000)
);
CREATE INDEX "InterviewChatMessage_sessionId_createdAt_idx" ON "InterviewChatMessage"("sessionId", "createdAt");
CREATE INDEX "InterviewChatMessage_memberId_idx" ON "InterviewChatMessage"("memberId");
ALTER TABLE "InterviewChatMessage" ADD CONSTRAINT "InterviewChatMessage_sessionId_fkey"
 FOREIGN KEY ("sessionId") REFERENCES "InterviewCollaboration"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InterviewChatMessage" ADD CONSTRAINT "InterviewChatMessage_memberId_fkey"
 FOREIGN KEY ("memberId") REFERENCES "ClubMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE FUNCTION outclass_interview_chat_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'Interview chat messages are immutable'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public."InterviewCollaboration" c JOIN public."ClubMember" m ON m."clubId"=c."clubId" WHERE c.id=NEW."sessionId" AND m.id=NEW."memberId") THEN
  RAISE EXCEPTION 'Interview chat member scope mismatch'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "InterviewChatMessage_guard" BEFORE INSERT OR UPDATE ON "InterviewChatMessage" FOR EACH ROW EXECUTE FUNCTION outclass_interview_chat_guard();

ALTER TABLE "InterviewChatMessage" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "InterviewChatMessage" FROM PUBLIC;
REVOKE ALL ON FUNCTION outclass_interview_chat_guard() FROM PUBLIC;
DO $runtime$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
  EXECUTE format('REVOKE ALL ON "InterviewChatMessage" FROM %I',r);
  EXECUTE format('REVOKE ALL ON FUNCTION outclass_interview_chat_guard() FROM %I',r);
 END IF; END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='outclass_production_app') THEN
  GRANT SELECT,INSERT,DELETE ON "InterviewChatMessage" TO outclass_production_app;
  GRANT EXECUTE ON FUNCTION outclass_interview_chat_guard() TO outclass_production_app;
  CREATE POLICY interview_chat_runtime_read ON "InterviewChatMessage" FOR SELECT TO outclass_production_app USING (true);
  CREATE POLICY interview_chat_runtime_insert ON "InterviewChatMessage" FOR INSERT TO outclass_production_app WITH CHECK (true);
  CREATE POLICY interview_chat_runtime_delete ON "InterviewChatMessage" FOR DELETE TO outclass_production_app USING (true);
 END IF;
END $runtime$;
COMMIT;
