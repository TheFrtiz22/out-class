-- Removes what a load-test run created so it can repeat without reseeding: the load-test
-- students' applications (answers cascade), their notifications (outbox and push rows cascade),
-- email deliveries, and the Auth sessions minted for them. Touches only lt-* students and
-- loadtest-club-* clubs. Usage: psql "$LOADTEST_DATABASE_URL" -f reset.sql
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL statement_timeout = '300s';
CREATE TEMP TABLE lt_students ON COMMIT DROP AS SELECT id FROM "User" WHERE email LIKE 'lt-%@virginia.edu';
DELETE FROM "UserNotification" n USING lt_students s WHERE n."userId" = s.id;
DELETE FROM "NotificationEmailDelivery" d USING lt_students s WHERE d."userId" = s.id;
DELETE FROM "Application" a USING lt_students s, "Club" c
  WHERE a."studentId" = s.id AND c.id = a."clubId" AND c.slug LIKE 'loadtest-club-%';
COMMIT;
DO $$
BEGIN
  DELETE FROM auth.sessions s USING auth.users u WHERE u.id = s.user_id AND u.email LIKE 'lt-%@virginia.edu';
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'Could not remove load-test Auth sessions (insufficient privilege); they expire on their own.';
END $$;
SELECT (SELECT count(*) FROM "Application" a JOIN "User" u ON u.id = a."studentId" WHERE u.email LIKE 'lt-%@virginia.edu') AS remaining_applications,
       (SELECT count(*) FROM "UserNotification" n JOIN "User" u ON u.id = n."userId" WHERE u.email LIKE 'lt-%@virginia.edu') AS remaining_notifications;
