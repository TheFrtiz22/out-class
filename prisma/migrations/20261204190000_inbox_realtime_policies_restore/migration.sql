-- Restore the live inbox Realtime policies on databases that lost them.
--
-- 20261104230000_inbox_realtime_signal created two policies on realtime.messages. Supabase owns
-- the realtime schema, so a copy of the database that restores only the application schemas keeps
-- the inbox trigger and function but not these policies, while _prisma_migrations still marks that
-- migration applied. That is the state of the OutClass 1.0 project after the Dec 4 2026 move:
-- realtime.messages has row-level security on and no policies, so Realtime refuses every
-- inbox:<userId> join and browsers fall back to refreshing on focus.
--
-- This re-creates the same two policies, unchanged. It is forward-only, additive and safe to
-- re-run: on a database that already has them it replaces each with an identical copy. The trigger
-- and function are not touched. On plain PostgreSQL (tests, local fixtures) it is a no-op.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DO $migration$ BEGIN
  IF to_regclass('realtime.messages') IS NULL
    OR to_regprocedure('realtime.topic()') IS NULL
    OR to_regprocedure('auth.uid()') IS NULL THEN
    RAISE NOTICE 'Supabase Realtime is absent; live inbox policies are not installed.';
    RETURN;
  END IF;
  -- Without RLS the receive policy would not confine topics; refuse, as the original migration does.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = pg_catalog.to_regclass('realtime.messages') AND relrowsecurity) THEN
    RAISE EXCEPTION USING ERRCODE = '55000',
      MESSAGE = 'realtime.messages must have row-level security enabled before installing live inbox policies.';
  END IF;

  -- Receive: a signed-in user may join only their own inbox topic.
  DROP POLICY IF EXISTS outclass_inbox_signal_receive ON realtime.messages;
  CREATE POLICY outclass_inbox_signal_receive ON realtime.messages
    FOR SELECT TO authenticated
    USING (extension = 'broadcast' AND (SELECT realtime.topic()) = 'inbox:' || (SELECT auth.uid())::text);
  -- Send: no browser role may publish on any inbox topic, even if another
  -- permissive policy is added later. The trigger's definer role bypasses RLS.
  DROP POLICY IF EXISTS outclass_inbox_signal_no_client_send ON realtime.messages;
  CREATE POLICY outclass_inbox_signal_no_client_send ON realtime.messages
    AS RESTRICTIVE FOR INSERT TO PUBLIC
    WITH CHECK (topic NOT LIKE 'inbox:%');
END $migration$;
COMMIT;
