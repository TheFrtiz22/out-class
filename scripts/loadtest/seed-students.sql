-- Load-test students 1..:students: the app's User and StudentProfile rows, as signup
-- (auth trigger / requireAuth upsert) and the profile form (actions/profile.ts) would create them.
-- Only for students whose Supabase Auth user exists. Idempotent.
\set ON_ERROR_STOP on
\ir functions.sql
BEGIN;
SET LOCAL statement_timeout = '120s';

INSERT INTO "User" (id, email, role, "createdAt")
SELECT pg_temp.lt_student(i), 'lt-' || lpad(i::text, 5, '0') || '@virginia.edu', 'STUDENT', now()
FROM generate_series(1, :students) AS i
WHERE EXISTS (SELECT 1 FROM auth.users a WHERE a.id = pg_temp.lt_student(i)::uuid)
ON CONFLICT (id) DO NOTHING;

INSERT INTO "StudentProfile" (id, "userId", "firstName", "lastName", "computingId", major, "gradYear", phone)
SELECT pg_temp.lt_uuid('outclass-loadtest-profile-' || i), pg_temp.lt_student(i), 'Load', 'Tester ' || lpad(i::text, 5, '0'),
  'lt-' || lpad(i::text, 5, '0'), (ARRAY['Economics', 'Computer Science', 'Biology', 'History'])[1 + i % 4], 2028, '+14345550123'
FROM generate_series(1, :students) AS i
WHERE EXISTS (SELECT 1 FROM "User" u WHERE u.id = pg_temp.lt_student(i))
ON CONFLICT ("userId") DO NOTHING;

COMMIT;
SELECT count(*) AS loadtest_students_ready FROM "StudentProfile" WHERE "computingId" LIKE 'lt-%';
