-- Questions keep the meaning they had when they were answered (actions/club-settings.ts,
-- actions/applications.ts, utils/application-statement.ts, lib/application-form-version.ts).
--
-- Before: a leader could rewrite the prompt of a question students had already answered. The stored
-- answers then appeared, to the student and to reviewers, under a question the student never saw.
-- After:
--   * ApplicationQuestion."replacesId": a question created to replace an answered one points at it.
--     The settings action archives the answered question (keeping its prompt and answers) and adds
--     the replacement in its place.
--   * Trigger "ApplicationQuestion_answered_guard": once a question has an answer, its id, club,
--     prompt, type and choices cannot change. Archiving, order, required and limits still can.
--     A replacement must replace a question of the same club.
--   * Application."formVersion": the form version (lib/application-form-version.ts, "fv1:" and a
--     SHA-256) of the questions a draft or submission was last saved against.
--   * public.outclass_save_application(..., p_form_version): the one-statement save with the prompt in
--     its question fingerprint, storing p_form_version. Same body, locks, grants and result codes as
--     20261130120000 otherwise. The 14-argument version is left as it is for code deployed before
--     this change; the new code no longer calls it.
--
-- ORDER: apply, then deploy. The new code writes "formVersion" and calls the 15-argument function.
-- Code that is still running from before keeps working, except that a leader who edits the prompt
-- of an answered question in that window gets an error instead of an in-place edit.
--   * A draft keeps its stored answers to replaced questions (for the comparison) when it is saved
--     again; submitting removes them, so a submission holds only answers to the current form.
--
-- Locks: ACCESS EXCLUSIVE on "ApplicationQuestion" and "Application" for the ADD COLUMN, foreign key,
-- CHECK and trigger statements. The columns are nullable with no default (no rewrite); the foreign
-- key and CHECK are validated against existing rows, which reads each table once (small at pilot
-- size). Each lock waits at most 3 s and each statement runs at most 10 s, otherwise the migration
-- fails and changes nothing (one transaction). Additive only.
-- Rollback: roll the code back first (it runs against this schema), then, if needed, a forward
-- migration that drops the trigger, the guard function, the 15-argument function, the CHECK and
-- the two columns.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

ALTER TABLE "ApplicationQuestion" ADD COLUMN "replacesId" TEXT;
ALTER TABLE "ApplicationQuestion" ADD CONSTRAINT "ApplicationQuestion_replacesId_fkey"
  FOREIGN KEY ("replacesId") REFERENCES "ApplicationQuestion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "ApplicationQuestion_replacesId_idx" ON "ApplicationQuestion"("replacesId");

ALTER TABLE "Application" ADD COLUMN "formVersion" TEXT;
ALTER TABLE "Application" ADD CONSTRAINT "Application_formVersion_format"
  CHECK ("formVersion" IS NULL OR "formVersion" ~ '^fv1:[0-9a-f]{64}$');

CREATE FUNCTION public.outclass_answered_question_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (NEW.id IS DISTINCT FROM OLD.id OR NEW."clubId" IS DISTINCT FROM OLD."clubId"
       OR NEW.prompt IS DISTINCT FROM OLD.prompt OR NEW.type IS DISTINCT FROM OLD.type
       OR NEW.options IS DISTINCT FROM OLD.options)
     AND EXISTS (SELECT 1 FROM public."ApplicationAnswer" a WHERE a."questionId" = OLD.id) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'An answered question cannot change what it asks; add a replacement question instead';
  END IF;
  IF NEW."replacesId" IS NOT NULL AND (TG_OP = 'INSERT' OR NEW."replacesId" IS DISTINCT FROM OLD."replacesId")
     AND NOT EXISTS (SELECT 1 FROM public."ApplicationQuestion" q
       WHERE q.id = NEW."replacesId" AND q."clubId" = NEW."clubId" AND q.id <> NEW.id) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'A replacement question must replace another question of the same club';
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.outclass_answered_question_guard() FROM PUBLIC;
DO $guard$ DECLARE r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.outclass_answered_question_guard() FROM %I', r);
    END IF;
  END LOOP;
END $guard$;
CREATE TRIGGER "ApplicationQuestion_answered_guard" BEFORE INSERT OR UPDATE ON "ApplicationQuestion"
  FOR EACH ROW EXECUTE FUNCTION public.outclass_answered_question_guard();

CREATE OR REPLACE FUNCTION public.outclass_save_application(
  p_student_id TEXT,
  p_club_id TEXT,
  p_school_id TEXT,
  p_submit BOOLEAN,
  p_now TIMESTAMPTZ,
  p_test_requirement TEXT,
  p_profile TEXT,
  p_questions TEXT,
  p_round_id TEXT,
  p_application_id TEXT,
  p_check_cycle BOOLEAN,
  p_cycle_id TEXT,
  p_expected_answers TEXT,
  p_answers TEXT,
  p_form_version TEXT
) RETURNS TABLE (result TEXT, application_id TEXT)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
SET lock_timeout = '3s'
AS $fn$
#variable_conflict use_column
DECLARE
  v_now TIMESTAMP(3);
  v_profile JSONB := NULLIF(p_profile::JSONB, 'null'::JSONB);
  v_questions JSONB := p_questions::JSONB;
  v_expected JSONB := NULLIF(p_expected_answers::JSONB, 'null'::JSONB);
  v_application_id TEXT := NULLIF(p_application_id, '');
  v_cycle_id TEXT := NULLIF(p_cycle_id, '');
  v_test_requirement TEXT := NULLIF(p_test_requirement, '');
  v_club RECORD;
  v_club_found BOOLEAN;
  v_id TEXT;
  v_rows INTEGER;
  v_stored JSONB;
  v_new JSONB;
BEGIN
  -- 1. The club, FOR SHARE, as assertClubOperational takes it: leader configuration changes,
  --    decisions and suspension (FOR UPDATE) still serialize against this save.
  SELECT c."suspendedAt", c."schoolId", c."applicationOpen", c."applicationDeadline", c."testRequirement"
    INTO v_club FROM "Club" c WHERE c.id = p_club_id FOR SHARE;
  v_club_found := FOUND;
  IF v_club_found THEN
    IF v_club."suspendedAt" IS NOT NULL THEN RETURN QUERY SELECT 'SUSPENDED'::TEXT, NULL::TEXT; RETURN; END IF;
  END IF;

  -- 2. The student's row: one student's concurrent tabs are ordered here, so a second open
  --    application is never created (the partial unique index is the backstop).
  PERFORM 1 FROM "User" u WHERE u.id = p_student_id FOR UPDATE;
  -- After both lock waits: never earlier than the caller's clock, never earlier than now.
  v_now := GREATEST(p_now AT TIME ZONE 'UTC', clock_timestamp() AT TIME ZONE 'UTC');

  -- 3. Profile facts the early read used (profile edits and graduation hold the same User lock).
  IF (SELECT CASE WHEN p.id IS NULL THEN NULL ELSE jsonb_build_object(
        'alumni', p."graduatedAt" IS NOT NULL AND p."graduatedAt" <= v_now,
        'phone', CASE WHEN p_submit THEN p.phone END,
        'sat', CASE WHEN p_submit THEN p."satScore" END,
        'act', CASE WHEN p_submit THEN p."actScore" END) END
      FROM (SELECT 1) one LEFT JOIN "StudentProfile" p ON p."userId" = p_student_id) IS DISTINCT FROM v_profile THEN
    RETURN QUERY SELECT 'STALE_PROFILE'::TEXT, NULL::TEXT; RETURN;
  END IF;

  -- 4. Club configuration, in the action's refusal order.
  IF NOT v_club_found THEN RETURN QUERY SELECT 'CLOSED'::TEXT, NULL::TEXT; RETURN; END IF;
  IF v_club."schoolId" IS DISTINCT FROM p_school_id THEN
    RETURN QUERY SELECT 'STALE_SCHOOL'::TEXT, NULL::TEXT; RETURN;
  END IF;
  IF p_submit AND NOT (v_club."applicationOpen" AND (v_club."applicationDeadline" IS NULL OR v_club."applicationDeadline" > v_now)) THEN
    RETURN QUERY SELECT 'CLOSED'::TEXT, NULL::TEXT; RETURN;
  END IF;
  IF p_submit AND v_club."testRequirement" IS DISTINCT FROM v_test_requirement THEN
    RETURN QUERY SELECT 'STALE_TEST_REQUIREMENT'::TEXT, NULL::TEXT; RETURN;
  END IF;

  -- 5. The questions the answers were validated against, in form order, with what each one asks:
  --    a prompt edited after the early read hands over to the interactive path, which refuses the
  --    save as made against an older form.
  IF (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id', q.id, 'prompt', q.prompt, 'type', q.type, 'required', q.required, 'options', to_jsonb(q.options),
          'wordLimit', q."wordLimit", 'characterLimit', q."characterLimit", 'showIf', q."showIf") ORDER BY q."order", q.id), '[]'::JSONB)
      FROM "ApplicationQuestion" q WHERE q."clubId" = p_club_id AND q."archivedAt" IS NULL) IS DISTINCT FROM v_questions THEN
    RETURN QUERY SELECT 'STALE_QUESTIONS'::TEXT, NULL::TEXT; RETURN;
  END IF;

  -- 6. The round is still a first (lowest-order, unarchived) round of this club.
  IF NOT EXISTS (
    SELECT 1 FROM "PipelineRound" r
    WHERE r.id = p_round_id AND r."clubId" = p_club_id AND r."archivedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "PipelineRound" o WHERE o."clubId" = p_club_id AND o."archivedAt" IS NULL AND o."order" < r."order")
  ) THEN
    RETURN QUERY SELECT 'STALE_ROUND'::TEXT, NULL::TEXT; RETURN;
  END IF;

  -- 7. The student's open (non-rejected) application is the one the early read found, or still none.
  SELECT a.id INTO v_id FROM "Application" a
    WHERE a."studentId" = p_student_id AND a."clubId" = p_club_id AND a.status <> 'REJECTED'
    ORDER BY a."submittedAt" DESC NULLS FIRST, a.id LIMIT 1;
  IF v_id IS DISTINCT FROM v_application_id THEN
    RETURN QUERY SELECT 'STALE_APPLICATION'::TEXT, NULL::TEXT; RETURN;
  END IF;

  -- 8. The club's single active recruitment cycle (or none), when the early read used it.
  IF p_check_cycle AND (
    SELECT CASE WHEN count(*) = 1 THEN min(c.id) END
    FROM (SELECT rc.id FROM "RecruitmentCycle" rc WHERE rc."clubId" = p_club_id AND rc."archivedAt" IS NULL LIMIT 2) c
  ) IS DISTINCT FROM v_cycle_id THEN
    RETURN QUERY SELECT 'STALE_CYCLE'::TEXT, NULL::TEXT; RETURN;
  END IF;

  -- 8b. A new application after a rejection: still allowed in this cycle
  --     (lib/recruitment-cycle.ts reapplicationUnavailable; rejections take the club lock).
  IF v_id IS NULL AND EXISTS (
    SELECT 1 FROM "Application" a WHERE a."studentId" = p_student_id AND a."clubId" = p_club_id AND a.status = 'REJECTED'
  ) AND (v_cycle_id IS NULL OR EXISTS (
    SELECT 1 FROM "Application" a JOIN "RecruitmentCycle" rc ON rc.id = v_cycle_id
    WHERE a."studentId" = p_student_id AND a."clubId" = p_club_id AND a.status = 'REJECTED'
      AND (a."recruitmentCycleId" = v_cycle_id OR (a."recruitmentCycleId" IS NULL AND a."submittedAt" >= rc."createdAt"))
  )) THEN
    RETURN QUERY SELECT 'STALE_REAPPLY'::TEXT, NULL::TEXT; RETURN;
  END IF;

  -- Answers as a sorted [[questionId, response], ...] set.
  SELECT COALESCE(jsonb_agg(e ORDER BY e->>0, e->>1), '[]'::JSONB) INTO v_new FROM jsonb_array_elements(p_answers::JSONB) e;
  IF v_id IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_array(x."questionId", x.response) ORDER BY x."questionId", x.response), '[]'::JSONB)
      INTO v_stored FROM "ApplicationAnswer" x JOIN "ApplicationQuestion" sq ON sq.id = x."questionId"
      WHERE x."applicationId" = v_id AND sq."archivedAt" IS NULL;
    -- 9. The stored answers the other-tab check compared against are still the stored answers.
    IF v_expected IS NOT NULL AND v_stored IS DISTINCT FROM
       (SELECT COALESCE(jsonb_agg(e ORDER BY e->>0, e->>1), '[]'::JSONB) FROM jsonb_array_elements(v_expected) e) THEN
      RETURN QUERY SELECT 'STALE_ANSWERS'::TEXT, NULL::TEXT; RETURN;
    END IF;

    -- 10. Same columns as the Prisma updateMany; the status predicate refuses a non-draft.
    IF p_submit THEN
      UPDATE "Application" a SET status = 'SUBMITTED', "roundId" = p_round_id, "submittedAt" = v_now,
        "recruitmentCycleId" = COALESCE(a."recruitmentCycleId", v_cycle_id), "formVersion" = p_form_version
        WHERE a.id = v_id AND a."studentId" = p_student_id AND a.status = 'DRAFTING';
    ELSE
      UPDATE "Application" a SET status = 'DRAFTING', "formVersion" = p_form_version
        WHERE a.id = v_id AND a."studentId" = p_student_id AND a.status = 'DRAFTING';
    END IF;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RETURN QUERY SELECT 'SUBMITTED'::TEXT, NULL::TEXT; RETURN; END IF;
    -- ApplicationAnswer has no triggers and nothing references its ids, so identical answers are kept.
    -- A draft keeps its answers to replaced (archived) questions for the comparison; a submission
    -- holds only the answers to the current form. v_stored covers the current questions only.
    IF p_submit THEN
      DELETE FROM "ApplicationAnswer" x USING "ApplicationQuestion" dq
        WHERE x."applicationId" = v_id AND dq.id = x."questionId" AND dq."archivedAt" IS NOT NULL;
    END IF;
    IF v_stored IS DISTINCT FROM v_new THEN
      DELETE FROM "ApplicationAnswer" x USING "ApplicationQuestion" dq
        WHERE x."applicationId" = v_id AND dq.id = x."questionId" AND dq."archivedAt" IS NULL;
      INSERT INTO "ApplicationAnswer" (id, "applicationId", "questionId", response)
        SELECT gen_random_uuid()::TEXT, v_id, e->>0, e->>1 FROM jsonb_array_elements(v_new) e;
    END IF;
    RETURN QUERY SELECT 'OK'::TEXT, v_id; RETURN;
  END IF;

  v_id := gen_random_uuid()::TEXT;
  INSERT INTO "Application" (id, "studentId", "clubId", "roundId", status, "submittedAt", "recruitmentCycleId", "formVersion")
    VALUES (v_id, p_student_id, p_club_id, p_round_id,
      CASE WHEN p_submit THEN 'SUBMITTED'::"AppStatus" ELSE 'DRAFTING'::"AppStatus" END,
      CASE WHEN p_submit THEN v_now END,
      CASE WHEN p_submit THEN v_cycle_id END, p_form_version);
  INSERT INTO "ApplicationAnswer" (id, "applicationId", "questionId", response)
    SELECT gen_random_uuid()::TEXT, v_id, e->>0, e->>1 FROM jsonb_array_elements(v_new) e;
  RETURN QUERY SELECT 'OK'::TEXT, v_id;
END $fn$;

-- Server roles only (see the header). Grant before revoking PUBLIC, so no server writer is ever without it.
DO $grants$ DECLARE r TEXT; sig CONSTANT TEXT :=
  'public.outclass_save_application(text,text,text,boolean,timestamp with time zone,text,text,text,text,text,boolean,text,text,text,text)';
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname NOT IN ('anon', 'authenticated') AND rolname !~ '^pg_'
      AND (rolname IN ('outclass_production_app', 'outclass_web_runtime')
        OR (has_table_privilege(oid, 'public."Application"', 'INSERT')
          AND has_table_privilege(oid, 'public."Application"', 'UPDATE')))
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', sig, r);
  END LOOP;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', sig);
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', sig, r);
    END IF;
  END LOOP;
  -- A grant made by another grantor survives these revokes: stop rather than ship a browser-callable function.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(sig) AND a.grantee = 0) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = format('%s is still executable by PUBLIC; revoke that grant as its grantor, then re-run', sig);
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) AND has_function_privilege(r, sig, 'EXECUTE') THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = format('%s is still executable by %s; revoke that grant as its grantor, then re-run', sig, r);
    END IF;
  END LOOP;
END $grants$;
COMMIT;
