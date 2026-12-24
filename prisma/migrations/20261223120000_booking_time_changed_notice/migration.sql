-- Applicant notice when a booking moves to another time (UPDATE OF "slotId" on InterviewBooking).
-- Until now no code updated a booking in place: a move was a DELETE and an INSERT, so the applicant
-- got "Interview booking cancelled" and then "Interview confirmed". The interview schedule import
-- (actions/interview-schedule.ts) now moves a booking within its room by updating its slot, which
-- fires this trigger's UPDATE branch once. That branch's wording changes from
-- "Interview booking updated" to "Interview time changed", with a body that says so.
--
-- The body is copied verbatim from the latest definition (20261105190000_student_workspace_paths)
-- with only the UPDATE title and body changed; INSERT and DELETE notices, the event key, the type and
-- the link are the same. CREATE OR REPLACE keeps the owner, the grants (no PUBLIC execute), the
-- pinned search_path and the booking_notification trigger that calls it. No table, row, policy or
-- lock beyond the function's own catalog row changes.
-- Either deploy order is safe: before this is applied the same single notice is sent with the old
-- "Interview booking updated" title. Rollback: re-apply the 20261105190000 definition.

BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION outclass_booking_notification() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$ DECLARE app "Application"; BEGIN
  SELECT * INTO app FROM "Application" WHERE id=COALESCE(NEW."applicationId",OLD."applicationId");
  IF app.id IS NULL THEN RETURN COALESCE(NEW,OLD); END IF;
  PERFORM outclass_notify(app."studentId",app."clubId",'booking:'||COALESCE(NEW.id,OLD.id)||':'||TG_OP||':'||gen_random_uuid()::text,'INTERVIEW',
    CASE WHEN TG_OP='DELETE' THEN 'Interview booking cancelled' WHEN TG_OP='INSERT' THEN 'Interview confirmed' ELSE 'Interview time changed' END,
    CASE WHEN TG_OP='UPDATE' THEN 'Your interview has a new time. Open your application to review your current interview schedule.' ELSE 'Open your application to review your current interview schedule.' END,
    CASE WHEN COALESCE(NEW."roundId",OLD."roundId") IS NULL THEN '/applications' ELSE '/interviews/book?clubId='||app."clubId"||'&roundId='||COALESCE(NEW."roundId",OLD."roundId") END);
  RETURN COALESCE(NEW,OLD);
END $$;
COMMIT;
