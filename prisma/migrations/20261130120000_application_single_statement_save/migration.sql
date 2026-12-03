-- One-statement application save and submit (actions/applications.ts, utils/application-statement.ts).
--
-- Why: on a transaction pooler the interactive save held one scarce server connection across
-- about twelve app-to-database round trips. The action now reads and validates everything that
-- needs no lock first, outside any transaction, and then calls this function once. The function
-- takes the same locks in the same order as the interactive path (club FOR SHARE, then the
-- student's User row FOR UPDATE), re-checks under them every input the early read may have
-- missed, and writes the Application and its answers. Its writes are ordinary INSERT/UPDATE/
-- DELETE statements, so every existing trigger (application_notification and through it
-- outclass_notify, the email outbox and the inbox realtime signal; outclass_decision_state_revision)
-- fires exactly as it does for the Prisma writes.
--
-- Result codes (the action maps them to its existing refusals):
--   OK         written; application_id is the application's id
--   STALE_*    something read before the locks changed (the suffix names which input); nothing was
--              written. The action re-runs the save on the interactive path, which decides it
--              exactly as before.
--   SUSPENDED  the club is suspended (CLUB_SUSPENDED)
--   CLOSED     the club is gone, or a submit after applications closed or the deadline passed
--   SUBMITTED  the application is no longer a draft ("already been submitted")
--
-- SECURITY INVOKER: it runs with the caller's own table privileges and row-level security, so it
-- grants nothing the server role could not already do with Prisma. Identity, school scope and
-- answer validation stay in the server action; only server roles may execute it. EXECUTE goes to
-- outclass_production_app, outclass_web_runtime and every other non-browser role that can already
-- INSERT and UPDATE "Application" (on Supabase that includes service_role, postgres and
-- supabase_admin): for an INVOKER function that adds no capability, since those roles can already
-- write the same rows directly. PUBLIC, anon and authenticated are revoked, and the migration
-- aborts if any of them can still execute it (a grant made by another grantor).
-- Answer question ids are not re-checked against p_club_id here: the question fingerprint
-- (step 5) plus the action's answerErrors (every answer must name one of the club's current
-- questions) cover it, which is safe because only server roles can call this function.
--
-- Time: the deadline, the alumni gate and submittedAt use the later of the caller's clock and the
-- database clock read after the locks, so a submit that waited past the deadline is refused.
-- Timeouts: lock_timeout is 3 s for every lock wait inside it, as clubWriteTransaction sets. The
-- interactive path's 10 s statement_timeout cannot be set from inside the running statement; with
-- every wait bounded by lock_timeout the rest is a handful of indexed single-row statements. If
-- the role's own statement_timeout cancels the call (57014), the action reports the busy wording.
--
-- No parameter is ever NULL: JSON inputs arrive as TEXT ('null' means none) and absent ids or the
-- test requirement as '' (NULLIF-ed below), so no engine has to type a NULL parameter.
--
-- ORDER: either order is safe. The code falls back to the interactive path while this function
-- is missing (undefined_function 42883) or not executable (42501), so the code may ship first;
-- applying this migration first changes nothing until that code is live. Preferred: apply, then
-- deploy. Catalog change only (no table rewrite); safe to repeat.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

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
  p_answers TEXT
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

  -- 5. The questions the answers were validated against, in form order.
  IF (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id', q.id, 'type', q.type, 'required', q.required, 'options', to_jsonb(q.options),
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
      INTO v_stored FROM "ApplicationAnswer" x WHERE x."applicationId" = v_id;
    -- 9. The stored answers the other-tab check compared against are still the stored answers.
    IF v_expected IS NOT NULL AND v_stored IS DISTINCT FROM
       (SELECT COALESCE(jsonb_agg(e ORDER BY e->>0, e->>1), '[]'::JSONB) FROM jsonb_array_elements(v_expected) e) THEN
      RETURN QUERY SELECT 'STALE_ANSWERS'::TEXT, NULL::TEXT; RETURN;
    END IF;

    -- 10. Same columns as the Prisma updateMany; the status predicate refuses a non-draft.
    IF p_submit THEN
      UPDATE "Application" a SET status = 'SUBMITTED', "roundId" = p_round_id, "submittedAt" = v_now,
        "recruitmentCycleId" = COALESCE(a."recruitmentCycleId", v_cycle_id)
        WHERE a.id = v_id AND a."studentId" = p_student_id AND a.status = 'DRAFTING';
    ELSE
      UPDATE "Application" a SET status = 'DRAFTING'
        WHERE a.id = v_id AND a."studentId" = p_student_id AND a.status = 'DRAFTING';
    END IF;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RETURN QUERY SELECT 'SUBMITTED'::TEXT, NULL::TEXT; RETURN; END IF;
    -- ApplicationAnswer has no triggers and nothing references its ids, so identical answers are kept.
    IF v_stored IS DISTINCT FROM v_new THEN
      DELETE FROM "ApplicationAnswer" x WHERE x."applicationId" = v_id;
      INSERT INTO "ApplicationAnswer" (id, "applicationId", "questionId", response)
        SELECT gen_random_uuid()::TEXT, v_id, e->>0, e->>1 FROM jsonb_array_elements(v_new) e;
    END IF;
    RETURN QUERY SELECT 'OK'::TEXT, v_id; RETURN;
  END IF;

  v_id := gen_random_uuid()::TEXT;
  INSERT INTO "Application" (id, "studentId", "clubId", "roundId", status, "submittedAt", "recruitmentCycleId")
    VALUES (v_id, p_student_id, p_club_id, p_round_id,
      CASE WHEN p_submit THEN 'SUBMITTED'::"AppStatus" ELSE 'DRAFTING'::"AppStatus" END,
      CASE WHEN p_submit THEN v_now END,
      CASE WHEN p_submit THEN v_cycle_id END);
  INSERT INTO "ApplicationAnswer" (id, "applicationId", "questionId", response)
    SELECT gen_random_uuid()::TEXT, v_id, e->>0, e->>1 FROM jsonb_array_elements(v_new) e;
  RETURN QUERY SELECT 'OK'::TEXT, v_id;
END $fn$;

-- Server roles only (see the header). Grant before revoking PUBLIC, so no server writer is ever without it.
DO $grants$ DECLARE r TEXT; sig CONSTANT TEXT :=
  'public.outclass_save_application(text,text,text,boolean,timestamp with time zone,text,text,text,text,text,boolean,text,text,text)';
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
