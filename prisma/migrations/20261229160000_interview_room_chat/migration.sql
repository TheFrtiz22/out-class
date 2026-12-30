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

-- Live delivery. After a message is stored, the server signals each interviewer in the room on their own
-- private topic, interview-chat:<userId>:<sessionId>. The signal is empty ('{}'), because Realtime keeps
-- broadcasts for days and chat must not be: the browser then reads the chat through the authorized endpoint.
-- Definer rights are needed only for realtime.send; a no-op where Supabase Realtime is absent.
CREATE FUNCTION public.outclass_signal_interview_chat(session_id text, recipient_ids text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE recipient text;
BEGIN
 IF to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NULL THEN RETURN; END IF;
 FOR recipient IN SELECT DISTINCT r FROM unnest(recipient_ids) AS r LOOP
  BEGIN
   PERFORM realtime.send('{}'::jsonb, 'chat', 'interview-chat:' || recipient || ':' || session_id, true);
  EXCEPTION WHEN OTHERS THEN
   RAISE WARNING 'interview chat signal skipped (%)', SQLSTATE;
  END;
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.outclass_signal_interview_chat(text, text[]) FROM PUBLIC;
DO $signal$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
  EXECUTE format('REVOKE ALL ON FUNCTION public.outclass_signal_interview_chat(text, text[]) FROM %I',r);
 END IF; END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='outclass_production_app') THEN
  GRANT EXECUTE ON FUNCTION public.outclass_signal_interview_chat(text, text[]) TO outclass_production_app;
 END IF;
END $signal$;
DO $realtime$ BEGIN
 IF to_regclass('realtime.messages') IS NULL OR to_regprocedure('realtime.topic()') IS NULL OR to_regprocedure('auth.uid()') IS NULL THEN
  RAISE NOTICE 'Supabase Realtime is absent; live interview chat signals are not installed.';
  RETURN;
 END IF;
 -- Without RLS the receive policy would not confine topics; refuse, as the inbox migration does.
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = pg_catalog.to_regclass('realtime.messages') AND relrowsecurity) THEN
  RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'realtime.messages must have row-level security enabled before installing live interview chat signals.';
 END IF;
 -- Receive: a signed-in user may join only topics that carry their own user id.
 CREATE POLICY outclass_interview_chat_receive ON realtime.messages FOR SELECT TO authenticated
  USING (extension = 'broadcast' AND (SELECT realtime.topic()) LIKE 'interview-chat:' || (SELECT auth.uid())::text || ':%');
 -- Send: no browser role may publish on these topics, even if another permissive policy is added later.
 CREATE POLICY outclass_interview_chat_no_client_send ON realtime.messages AS RESTRICTIVE FOR INSERT TO PUBLIC
  WITH CHECK (topic NOT LIKE 'interview-chat:%');
END $realtime$;
COMMIT;
