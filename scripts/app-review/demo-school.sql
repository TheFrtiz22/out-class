-- Demonstration school for the App Store / Google Play reviewer (docs/mobile/store/app-review-account.md).
-- Applied by hand by the owner, after the reviewer's Auth account exists. Fictional content only.
--   psql "<connection>" -v ON_ERROR_STOP=1 -f scripts/app-review/demo-school.sql
-- Its own School, so every listing scoped to a viewer's school (utils/school-scope.ts) shows the reviewer
-- these two clubs and no real one, and shows no real student these clubs.
-- Safe to run again: rows keep fixed ids; only the event dates move forward and the public event is
-- published again (a date change withdraws it). Nothing is deleted. Run it on the day of each submission:
-- the members meeting accepts check-ins for 21 days from then, and the public event is a week later.
BEGIN;

DO $review$
DECLARE
  reviewer text;
  joined constant text := 'a9900000-0000-4000-8000-000000000001'; -- the club the reviewer applies to
  led constant text := 'a9900000-0000-4000-8000-000000000002';    -- the club the reviewer leads
  co_owner constant text := 'a9900000-0000-4000-8000-000000000050';
  next_week timestamptz := (date_trunc('day', now() AT TIME ZONE 'America/New_York') + interval '7 days 18 hours') AT TIME ZONE 'America/New_York';
BEGIN
  SELECT id INTO reviewer FROM "User" WHERE email = 'appreview@out-class.net';
  IF reviewer IS NULL THEN
    RAISE EXCEPTION 'Create the appreview@out-class.net Auth account first';
  END IF;

  INSERT INTO "School" (id, key, name) VALUES ('school-app-review', 'app-review', 'OutClass Demo University') ON CONFLICT DO NOTHING;
  -- UNCONFIGURED: the domain places the account in this school and verifies nobody's identity.
  INSERT INTO "SchoolIdentifierType" (id, "schoolId", key, label, verification, "emailDomain")
  VALUES ('school-app-review-email', 'school-app-review', 'email', 'Demo email', 'UNCONFIGURED', 'out-class.net') ON CONFLICT DO NOTHING;

  INSERT INTO "StudentProfile" (id, "userId", "firstName", "lastName", "computingId", major, "gradYear", phone)
  VALUES ('a9900000-0000-4000-8000-000000000010', reviewer, 'App', 'Reviewer', 'appreview', 'Undeclared', 2029, '+14345550100') ON CONFLICT DO NOTHING;

  INSERT INTO "Club" (id, slug, name, tagline, description, color, category, "schoolId", "campusKey", "claimedAt", "applicationOpen", "isDiscoverable") VALUES
    (joined, 'demo-debate-society', 'Demo Debate Society', 'Learn to argue well.', 'A fictional club for trying OutClass. Members practise parliamentary debate every week and travel to two tournaments a semester.', '#232D4B', 'Academic', 'school-app-review', 'app-review', now(), true, true),
    (led, 'demo-outdoors-club', 'Demo Outdoors Club', 'Weekend hikes and climbs.', 'A fictional club for trying OutClass as a leader. Members hike, climb and camp on weekends, and beginners are welcome.', '#2F5D50', 'Recreation', 'school-app-review', 'app-review', now(), false, true)
  ON CONFLICT DO NOTHING;

  INSERT INTO "RecruitmentCycle" (id, "clubId", name) VALUES ('a9900000-0000-4000-8000-000000000020', joined, 'Demo recruitment') ON CONFLICT DO NOTHING;
  INSERT INTO "PipelineRound" (id, "clubId", name, type, "order") VALUES
    ('a9900000-0000-4000-8000-000000000021', joined, 'Application Review', 'APPLICATION_REVIEW', 0),
    ('a9900000-0000-4000-8000-000000000022', joined, 'Final Decision', 'FINAL_DECISION', 1)
  ON CONFLICT DO NOTHING;
  INSERT INTO "ApplicationQuestion" (id, "clubId", prompt, type, "order")
  VALUES ('a9900000-0000-4000-8000-000000000023', joined, 'Why would you like to join?', 'SHORT_ANSWER', 0) ON CONFLICT DO NOTHING;

  INSERT INTO "ClubMember" (id, "userId", "clubId", role, "isOwner", "accessRole", title)
  VALUES ('a9900000-0000-4000-8000-000000000030', reviewer, led, 'PRESIDENT', true, 'OWNER', 'President') ON CONFLICT DO NOTHING;

  -- A second, fictional owner: a club's only owner cannot delete their account, and the reviewer must be
  -- able to. It has no Auth account, so nobody can sign in as it, and it is sent no email.
  INSERT INTO "User" (id, email) VALUES (co_owner, 'demo-owner@demo.outclass.invalid') ON CONFLICT DO NOTHING;
  INSERT INTO "UserNotificationPreference" ("userId", "emailAnnouncements", "emailMessages", "emailApplications", "emailInterviews", "emailInvitations", "emailTasks", "emailPlatform", "updatedAt")
  VALUES (co_owner, false, false, false, false, false, false, false, now()) ON CONFLICT DO NOTHING;
  INSERT INTO "StudentProfile" (id, "userId", "firstName", "lastName", "computingId", major, "gradYear")
  VALUES ('a9900000-0000-4000-8000-000000000051', co_owner, 'Demo', 'Owner', 'demo-owner', 'Undeclared', 2028) ON CONFLICT DO NOTHING;
  INSERT INTO "ClubMember" (id, "userId", "clubId", role, "isOwner", "accessRole", title)
  VALUES ('a9900000-0000-4000-8000-000000000052', co_owner, led, 'PRESIDENT', true, 'OWNER', 'Co-President') ON CONFLICT DO NOTHING;

  INSERT INTO "Event" (id, "clubId", title, description, location, date, "endDate", audience, "isPublic") VALUES
    ('a9900000-0000-4000-8000-000000000040', joined, 'Demo open practice', 'Watch a practice round and meet the team.', 'Demo Hall 101', next_week, next_week + interval '1 hour', 'RECRUITMENT', true),
    ('a9900000-0000-4000-8000-000000000041', led, 'Demo members meeting', 'Plan the next hike.', 'Demo Hall 202', now(), now() + interval '21 days', 'MEMBERS', false)
  ON CONFLICT (id) DO UPDATE SET date = EXCLUDED.date, "endDate" = EXCLUDED."endDate";
  -- RSVPs need a publication approved at the event's current revision (outclass_publication_guard).
  INSERT INTO "EventPublication" ("eventId", status, category, "reviewedAt", "reviewedBy", "approvedRevision", "publishedAt", "updatedAt")
  SELECT id, 'PUBLISHED', 'Social', now(), co_owner, revision, now(), now() FROM "Event" WHERE id = 'a9900000-0000-4000-8000-000000000040'
  ON CONFLICT ("eventId") DO UPDATE SET status = EXCLUDED.status, "reviewedAt" = EXCLUDED."reviewedAt", "reviewedBy" = EXCLUDED."reviewedBy", "approvedRevision" = EXCLUDED."approvedRevision", "publishedAt" = EXCLUDED."publishedAt", "updatedAt" = EXCLUDED."updatedAt";
END
$review$;

COMMIT;
