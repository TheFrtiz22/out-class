-- Before `prisma migrate deploy` on the load-test branch: create the bounded runtime role the
-- production migrations expect (they grant to it only when it exists), so the branch gets the
-- same ownership and grants as production. NOLOGIN here; docs/loadtest.md says how to give it a
-- password if the preview should connect as it. Idempotent.
\set ON_ERROR_STOP on
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'outclass_production_app') THEN
    CREATE ROLE outclass_production_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END $$;
-- The operator must be able to hand tables to the role (PostgreSQL 16+ needs SET on it).
GRANT outclass_production_app TO CURRENT_USER;
