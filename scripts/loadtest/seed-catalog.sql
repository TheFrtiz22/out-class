-- Load-test catalog: 200 open UVA clubs, each with one pipeline round, one active recruitment
-- cycle and five questions (layout.mjs answersFor). Idempotent: re-running reopens the clubs and
-- moves the deadline forward; it never touches rows outside the load-test ids.
\set ON_ERROR_STOP on
\ir functions.sql
BEGIN;
SET LOCAL statement_timeout = '120s';

INSERT INTO "Club" (id, slug, name, "shortName", tagline, description, color, category, "schoolId", "campusKey",
  "applicationOpen", "applicationDeadline", "isDiscoverable", "claimedAt")
SELECT pg_temp.lt_club(c), 'loadtest-club-' || lpad(c::text, 3, '0'), 'Loadtest Club ' || lpad(c::text, 3, '0'), 'LT' || c,
  'A synthetic organization for load testing.',
  'Synthetic club created by the OutClass load-test harness. It holds no real students.',
  (ARRAY['#1f4e79', '#7a3b2e', '#2e6b4f', '#5b3c88'])[1 + c % 4],
  (ARRAY['Pre-Professional', 'Academic', 'Service', 'Arts & Culture'])[1 + c % 4],
  'school-uva', 'uva', true, now() + interval '30 days', true, now()
FROM generate_series(1, 200) AS c
ON CONFLICT (id) DO UPDATE SET "applicationOpen" = true, "applicationDeadline" = EXCLUDED."applicationDeadline", "suspendedAt" = NULL;

INSERT INTO "PipelineRound" (id, "clubId", name, "order")
SELECT pg_temp.lt_uuid('outclass-loadtest-round-' || c), pg_temp.lt_club(c), 'Application Review', 0
FROM generate_series(1, 200) AS c
ON CONFLICT (id) DO UPDATE SET "archivedAt" = NULL;

INSERT INTO "RecruitmentCycle" (id, "clubId", name)
SELECT pg_temp.lt_uuid('outclass-loadtest-cycle-' || c), pg_temp.lt_club(c), 'Fall 2026'
FROM generate_series(1, 200) AS c
ON CONFLICT (id) DO UPDATE SET "archivedAt" = NULL;

INSERT INTO "ApplicationQuestion" (id, "clubId", prompt, type, required, "wordLimit", options, "order")
SELECT pg_temp.lt_uuid('outclass-loadtest-question-' || c || '-' || q.n), pg_temp.lt_club(c), q.prompt, q.type::"QuestionType",
  q.required, q.word_limit, q.options, q.n
FROM generate_series(1, 200) AS c
CROSS JOIN (VALUES
  (1, 'Why do you want to join?', 'ESSAY', true, 250, ARRAY[]::text[]),
  (2, 'Which track interests you most?', 'MULTIPLE_CHOICE', true, NULL, ARRAY['Finance', 'Consulting', 'Technology', 'Policy']),
  (3, 'Anything else we should know?', 'ESSAY', false, 200, ARRAY[]::text[]),
  (4, 'Which programs would you join?', 'MULTI_SELECT', false, NULL, ARRAY['Mentorship', 'Case competitions', 'Socials', 'Speaker events', 'Service']),
  (5, 'How much time can you commit each week?', 'ESSAY', true, 150, ARRAY[]::text[])
) AS q(n, prompt, type, required, word_limit, options)
ON CONFLICT (id) DO UPDATE SET "archivedAt" = NULL;

COMMIT;
SELECT count(*) AS loadtest_clubs FROM "Club" WHERE slug LIKE 'loadtest-club-%';
