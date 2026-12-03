-- After `prisma migrate deploy`: the runtime role owns the application tables and can read
-- auth.sessions (utils/auth.ts verifiedSessionState), as scripts/run-disposable-postgres.cjs and
-- production do. No schema CREATE for anyone but the operator. Idempotent.
\set ON_ERROR_STOP on
-- A new owner needs CREATE on the schema for the hand-over (the same temporary grant
-- prisma/migrations/20261011002000_production_communications_runtime_access uses).
BEGIN;
GRANT CREATE ON SCHEMA public TO outclass_production_app;
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' AND tableowner <> 'outclass_production_app' LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO outclass_production_app', t);
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA public FROM outclass_production_app;
COMMIT;
DO $$
BEGIN
  GRANT USAGE ON SCHEMA auth TO outclass_production_app;
  GRANT SELECT ON auth.sessions TO outclass_production_app;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'Could not grant auth.sessions to outclass_production_app; grant it in the SQL editor (docs/loadtest.md).';
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SELECT count(*) FILTER (WHERE tableowner = 'outclass_production_app') AS runtime_owned_tables, count(*) AS public_tables
FROM pg_tables WHERE schemaname = 'public';
