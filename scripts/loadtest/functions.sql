-- Session-local helpers shared by the load-test SQL (docs/loadtest.md). They live in pg_temp,
-- so nothing is added to the application schema. Must stay identical to layout.mjs.
CREATE OR REPLACE FUNCTION pg_temp.lt_uuid(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT (substr(h, 1, 12) || '4' || substr(h, 14, 3)
    || substr('89ab', (('x' || substr(h, 17, 1))::bit(4)::int & 3) + 1, 1) || substr(h, 18))::uuid::text
  FROM md5(t) AS h
$$;
-- 1-based club number for 1-based student i: every 5th student targets one of 5 hot clubs,
-- the rest round-robin over the other 195 (layout.mjs clubFor).
CREATE OR REPLACE FUNCTION pg_temp.lt_club_for(i int) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN i % 5 = 0 THEN ((i / 5) % 5) + 1 ELSE 6 + ((i - i / 5) % 195) END
$$;
CREATE OR REPLACE FUNCTION pg_temp.lt_student(i int) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT pg_temp.lt_uuid('outclass-loadtest-student-' || i)
$$;
CREATE OR REPLACE FUNCTION pg_temp.lt_club(c int) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT pg_temp.lt_uuid('outclass-loadtest-club-' || c)
$$;
