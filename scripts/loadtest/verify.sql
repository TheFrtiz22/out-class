-- Post-run database check for the load test: aggregate counts only, never rows or PII.
-- Fails (non-zero exit) when any student holds two open applications to one club.
-- Usage: psql "$LOADTEST_DATABASE_URL" -v students=10000 -f verify.sql
\set ON_ERROR_STOP on
\ir functions.sql
\pset footer off
CREATE TEMP TABLE lt_students AS SELECT id FROM "User" WHERE email LIKE 'lt-%@virginia.edu';
CREATE TEMP TABLE lt_apps AS
  SELECT a.* FROM "Application" a JOIN lt_students s ON s.id = a."studentId";

\echo 'Applications'
SELECT :students AS expected,
  count(*) FILTER (WHERE status = 'SUBMITTED') AS submitted,
  count(*) FILTER (WHERE status = 'DRAFTING') AS drafts_left,
  count(*) FILTER (WHERE status NOT IN ('SUBMITTED', 'DRAFTING')) AS other_status,
  count(*) FILTER (WHERE status = 'SUBMITTED' AND "recruitmentCycleId" IS NULL) AS submitted_without_cycle,
  count(DISTINCT "studentId") AS students_with_an_application,
  min("submittedAt") AS first_submitted_at, max("submittedAt") AS last_submitted_at
FROM lt_apps;

\echo 'Integrity'
SELECT
  (SELECT count(*) FROM (SELECT 1 FROM lt_apps WHERE status <> 'REJECTED' GROUP BY "studentId", "clubId" HAVING count(*) > 1) d) AS duplicate_open_pairs,
  (SELECT count(*) FROM lt_apps a WHERE a."clubId" <> pg_temp.lt_club(pg_temp.lt_club_for(substr((SELECT email FROM "User" u WHERE u.id = a."studentId"), 4, 5)::int))) AS applications_to_unexpected_club,
  (SELECT count(*) FROM "ApplicationAnswer" x JOIN lt_apps a ON a.id = x."applicationId") AS answers,
  (SELECT count(*) FROM lt_apps a WHERE a.status = 'SUBMITTED' AND (SELECT count(*) FROM "ApplicationAnswer" x WHERE x."applicationId" = a.id) <> 5) AS submitted_with_wrong_answer_count;

\echo 'Notifications and email outbox'
SELECT
  (SELECT count(*) FROM "UserNotification" n JOIN lt_students s ON s.id = n."userId" WHERE n.type = 'APPLICATION') AS application_notifications,
  (SELECT count(*) FROM "NotificationEmailOutbox" o JOIN "UserNotification" n ON n.id = o."notificationId" JOIN lt_students s ON s.id = n."userId") AS outbox_rows,
  (SELECT count(*) FROM "NotificationEmailOutbox" o JOIN "UserNotification" n ON n.id = o."notificationId" JOIN lt_students s ON s.id = n."userId" WHERE o.status <> 'PENDING') AS outbox_rows_not_pending,
  (SELECT count(*) FROM "NotificationEmailDelivery" d JOIN lt_students s ON s.id = d."userId") AS email_deliveries;

\echo 'Hot clubs (expected = planned students for that club)'
SELECT c.slug,
  (SELECT count(*) FROM generate_series(1, :students) i WHERE pg_temp.lt_club_for(i) = h.n) AS expected,
  count(a.id) FILTER (WHERE a.status = 'SUBMITTED') AS submitted,
  count(a.id) FILTER (WHERE a.status = 'DRAFTING') AS drafts
FROM generate_series(1, 5) AS h(n)
JOIN "Club" c ON c.id = pg_temp.lt_club(h.n)
LEFT JOIN lt_apps a ON a."clubId" = c.id
GROUP BY h.n, c.slug ORDER BY h.n;

\echo 'Other clubs (submitted per club)'
SELECT count(*) AS clubs, min(n) AS min_submitted, round(avg(n), 1) AS avg_submitted, max(n) AS max_submitted
FROM (SELECT c.id, count(a.id) FILTER (WHERE a.status = 'SUBMITTED') AS n
      FROM "Club" c LEFT JOIN lt_apps a ON a."clubId" = c.id
      WHERE c.slug LIKE 'loadtest-club-%' AND c.id NOT IN (SELECT pg_temp.lt_club(n) FROM generate_series(1, 5) n)
      GROUP BY c.id) per_club;

SELECT count(*) > 0 AS has_duplicates FROM (SELECT 1 FROM lt_apps WHERE status <> 'REJECTED' GROUP BY "studentId", "clubId" HAVING count(*) > 1) d \gset
\if :has_duplicates
  DO $$ BEGIN RAISE EXCEPTION 'Duplicate open applications found for load-test students.'; END $$;
\endif
