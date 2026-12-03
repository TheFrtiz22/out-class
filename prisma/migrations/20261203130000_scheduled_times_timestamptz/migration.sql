BEGIN;
SET LOCAL lock_timeout = '5s';
-- Scheduled times become TIMESTAMPTZ, and each scheduled item records the IANA zone its times were
-- typed in.
--
-- What the existing values are: UTC. Prisma writes UTC into TIMESTAMP columns, the app's raw SQL
-- casts with AT TIME ZONE 'UTC', and both the production and staging databases run with
-- TimeZone = UTC and no role or database override (checked read-only on 2026-11-29), which is what
-- DEFAULT now() used. So every stored value is reinterpreted as the UTC instant it already was:
-- no instant moves.
--
-- How: the session zone is pinned to UTC for this transaction, so the implicit TIMESTAMP ->
-- TIMESTAMPTZ cast reads each value as UTC. With the session zone at UTC PostgreSQL 12+ changes the
-- column type without rewriting the table; the ACCESS EXCLUSIVE lock is brief. Dependent indexes and
-- CHECK constraints are rebuilt by PostgreSQL. lock_timeout makes this fail fast instead of queueing
-- behind a long transaction; run it in a quiet window and simply run it again if it times out.
--
-- Only scheduled times change here (events, interview slots and overrides, task due dates,
-- application deadlines, RSVP deadlines, scheduled sends). Bookkeeping columns (createdAt and the
-- like) are left for a later migration.
--
-- Rollback (instants are unchanged in either direction while the session zone is UTC):
--   SET LOCAL TIME ZONE 'UTC'; then ALTER each column back with TYPE TIMESTAMP(3), restore
--   "Event_all_day_dates" from 20261016020000, and DROP the three timezone columns.
SET LOCAL TIME ZONE 'UTC';

-- This CHECK reads the column as a UTC wall time (AT TIME ZONE 'UTC') before converting to New
-- York. On a TIMESTAMPTZ column the same text would mean something else, so it is dropped first and
-- restored below in the form that is correct for TIMESTAMPTZ.
ALTER TABLE "Event" DROP CONSTRAINT "Event_all_day_dates";

ALTER TABLE "Event"
 ALTER COLUMN "date" TYPE TIMESTAMPTZ(3),
 ALTER COLUMN "endDate" TYPE TIMESTAMPTZ(3),
 ADD COLUMN "timezone" TEXT,
 ADD CONSTRAINT "Event_timezone_shape" CHECK ("timezone" IS NULL OR "timezone" ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,99}$');

-- All-day events are campus calendar days: both ends are New York midnights, the end exclusive.
ALTER TABLE "Event" ADD CONSTRAINT "Event_all_day_dates" CHECK (
 NOT "allDay" OR ("endDate" IS NOT NULL AND "endDate" > "date"
 AND ("date" AT TIME ZONE 'America/New_York')::time = '00:00:00'
 AND ("endDate" AT TIME ZONE 'America/New_York')::time = '00:00:00'));

ALTER TABLE "EventPublication" ALTER COLUMN "rsvpDeadline" TYPE TIMESTAMPTZ(3);

ALTER TABLE "InterviewSlot"
 ALTER COLUMN "startTime" TYPE TIMESTAMPTZ(3),
 ALTER COLUMN "endTime" TYPE TIMESTAMPTZ(3);

ALTER TABLE "InterviewAvailabilityOverride"
 ALTER COLUMN "startTime" TYPE TIMESTAMPTZ(3),
 ALTER COLUMN "endTime" TYPE TIMESTAMPTZ(3);

ALTER TABLE "ClubTask"
 ALTER COLUMN "dueAt" TYPE TIMESTAMPTZ(3),
 ADD COLUMN "timezone" TEXT,
 ADD CONSTRAINT "ClubTask_timezone_shape" CHECK ("timezone" IS NULL OR "timezone" ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,99}$');

ALTER TABLE "Club"
 ALTER COLUMN "applicationDeadline" TYPE TIMESTAMPTZ(3),
 ADD COLUMN "applicationDeadlineTimezone" TEXT,
 ADD CONSTRAINT "Club_applicationDeadlineTimezone_shape" CHECK ("applicationDeadlineTimezone" IS NULL OR "applicationDeadlineTimezone" ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,99}$');

ALTER TABLE "ScheduledCommunication" ALTER COLUMN "scheduledAt" TYPE TIMESTAMPTZ(3);

-- The zone columns stay NULL for existing rows: which zone an old row was typed in is not recorded
-- (events and deadlines were typed in Eastern; meetings and task due dates in the browser's zone).
-- "InterviewRoom"."timezone" and "ScheduledCommunication"."timeZone" already hold theirs.
COMMIT;
