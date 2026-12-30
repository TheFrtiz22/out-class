BEGIN; SET LOCAL lock_timeout='5s';
-- Separate from the chat table, so the brief lock on realtime.messages is never held together with the
-- locks its foreign keys take. Without this migration the chat still works, on fallback reads.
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
