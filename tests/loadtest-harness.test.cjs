// Pure-function checks for the Apply load-test harness (scripts/loadtest, docs/loadtest.md):
// the production guard, deterministic fixture layout, the Server Action request encoding the
// browser uses, response classification, the Supabase auth cookie format and result merging.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const dir = path.join(__dirname, "..", "scripts", "loadtest");
const load = (name) => import(path.join(dir, name));
const optional = (name) => { try { return require(name); } catch { return null; } };

const good = {
  LOADTEST_DATABASE_URL: "postgresql://postgres.rwotkyakwecibdpzvcms:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres",
  LOADTEST_SUPABASE_URL: "https://rwotkyakwecibdpzvcms.supabase.co",
  LOADTEST_BASE_URL: "https://out-class-git-loadtest-apply-10k-team.vercel.app",
};

test("the guard accepts only the load-test branch and preview, and refuses production", async () => {
  const { assertLoadtestTarget } = await load("guard.mjs");
  assert.equal(assertLoadtestTarget(good, Object.keys(good)), true);
  const refuse = (env, pattern) => assert.throws(() => assertLoadtestTarget({ ...good, ...env }), pattern);
  refuse({ LOADTEST_DATABASE_URL: "postgresql://postgres.htlgjluegmdwfjkzzwic:pw@host/postgres" }, /names production/);
  refuse({ LOADTEST_BASE_URL: "https://www.out-class.net" }, /names production/);
  refuse({ LOADTEST_BYPASS_SECRET: "x-htlgjluegmdwfjkzzwic" }, /names production/);
  refuse({ LOADTEST_DATABASE_URL: "postgresql://postgres.nwjrfutbhqgrvwffzmqa:pw@host/postgres" }, /names production/);
  refuse({ LOADTEST_SUPABASE_URL: "https://otherref.supabase.co" }, /not the load-test branch/);
  refuse({ LOADTEST_SUPABASE_URL: "https://rwotkyakwecibdpzvcms.supabase.co.evil.example" }, /not the load-test branch/);
  refuse({ LOADTEST_DATABASE_URL: "postgresql://postgres:pw@db.otherref.supabase.co/postgres" }, /does not name/);
  refuse({ LOADTEST_DATABASE_URL: "psql -h aws-1-us-west-2.pooler.supabase.com -U postgres.rwotkyakwecibdpzvcms" }, /must start with postgresql/);
  refuse({ LOADTEST_DATABASE_URL: ' "postgresql://postgres.rwotkyakwecibdpzvcms:pw@host/postgres"' }, /must start with postgresql/);
  refuse({ LOADTEST_BASE_URL: "https://out-class-git-main-team.vercel.app" }, /not a Vercel preview of the loadtest branch/);
  refuse({ LOADTEST_BASE_URL: "http://out-class-git-loadtest-apply-10k-team.vercel.app" }, /https/);
  assert.throws(() => assertLoadtestTarget({}, ["LOADTEST_DATABASE_URL"]), /is not set/);
});

test("the fixture is deterministic: v4-shaped ids, 20% of students on 5 hot clubs, valid answers", async () => {
  const layout = await load("layout.mjs");
  assert.equal(layout.studentId(1), layout.studentId(1));
  for (const id of [layout.clubId(1), layout.studentId(42), layout.questionId(9, 4)])
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  // Must equal pg_temp.lt_uuid() in functions.sql (checked against PostgreSQL when this was written).
  assert.equal(layout.clubId(1), "cd2cb358-ef26-458f-ba46-d9711255821f");
  const perClub = new Map();
  for (let i = 1; i <= 10000; i++) perClub.set(layout.clubFor(i), (perClub.get(layout.clubFor(i)) || 0) + 1);
  assert.equal(perClub.size, 200);
  for (let c = 1; c <= 5; c++) assert.equal(perClub.get(c), 400);
  const others = [...perClub].filter(([c]) => c > 5).map(([, n]) => n);
  assert.ok(Math.min(...others) >= 41 && Math.max(...others) <= 42);
  const answers = layout.answersFor(17);
  assert.equal(answers.length, 5);
  assert.ok(layout.CHOICES.includes(answers[1].response));
  const chosen = JSON.parse(answers[3].response);
  assert.equal(new Set(chosen).size, 2);
  assert.ok(chosen.every((option) => layout.TOPICS.includes(option)));
  assert.ok(answers[0].response.split(/\s+/).length < 150);
  assert.equal(new Set(layout.shard(10, 3, 0).concat(layout.shard(10, 3, 1), layout.shard(10, 3, 2))).size, 10);
  assert.notEqual(layout.studentPassword(1, "a"), layout.studentPassword(2, "a"));
  assert.notEqual(layout.studentPassword(1, "a"), layout.studentPassword(1, "b"));
});

test("the Server Action request matches what Next 15's browser router sends", async () => {
  const lib = await load("lib.mjs");
  assert.equal(lib.encodeActionBody([{ clubId: "c", answers: [{ questionId: "q", response: "$5 dues" }] }]),
    '[{"clubId":"c","answers":[{"questionId":"q","response":"$$5 dues"}]}]');
  const tree = lib.clubRouterStateTree("loadtest-club-001");
  assert.deepEqual(JSON.parse(decodeURIComponent(lib.routerStateHeader("loadtest-club-001"))), tree);
  const next = optional("next/dist/server/app-render/types.js");
  const superstruct = optional("next/dist/compiled/superstruct");
  if (next && superstruct) assert.ok(superstruct.is(tree, next.flightRouterStateSchema), "router state must pass Next's own schema");
  const chunk = 'x=(0,a.createServerReference)("40f1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0",a.callServer,void 0,a.findSourceMapURL,"submitApplication"),' +
    'y=(0,a.createServerReference)("40aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",a.callServer,void 0,a.findSourceMapURL,"saveApplicationDraft")';
  assert.deepEqual(lib.findActionIds(chunk, "submitApplication"), ["40f1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0"]);
});

test("action responses are classified without leaking bodies", async () => {
  const { classifyActionResponse: classify } = await load("lib.mjs");
  const rsc = { "Content-Type": "text/x-component" };
  const ok = '0:{"a":"$@1","f":"","b":"build"}\n1:{"$action":"outclass.action/v1","ok":true,"data":{"success":true,"applicationId":"11111111-2222-4333-8444-555555555555"}}\n';
  assert.deepEqual(classify({ status: 200, headers: rsc, body: ok }), { ok: true, cls: "ok" });
  const refused = '1:{"$action":"outclass.action/v1","ok":false,"error":"Applications are closed for this club. Your saved draft is retained.","code":"ACTION_REFUSED"}';
  assert.equal(classify({ status: 200, headers: rsc, body: refused }).cls, "refused:ACTION_REFUSED:applications-are-closed-for-this-club-your-saved");
  assert.equal(classify({ status: 500, headers: rsc, body: '0:{"a":"$@1"}\n1:E{"digest":"123"}' }).cls, "thrown:http-500");
  assert.equal(classify({ status: 504, headers: { "X-Vercel-Error": "FUNCTION_INVOCATION_TIMEOUT" }, body: "" }).cls, "http-504:FUNCTION_INVOCATION_TIMEOUT");
  assert.equal(classify({ status: 303, headers: { "X-Action-Redirect": "/;replace" }, body: "" }).cls, "redirect:/");
  assert.equal(classify({ status: 404, headers: { "x-nextjs-action-not-found": "1" }, body: "" }).cls, "action-not-found");
  assert.equal(classify({ status: 0, errorCode: 1050 }).cls, "network:timeout");
  assert.equal(classify({ status: 429, headers: {}, body: "Too many" }).cls, "http-429");
});

test("auth cookies decode to the same session through @supabase/ssr", async () => {
  const { authCookies, cookieHeader, storedSession, MAX_CHUNK_SIZE } = await load("mint-sessions.mjs");
  const now = Math.floor(Date.now() / 1000);
  const session = storedSession({ access_token: "a".repeat(900), token_type: "bearer", expires_in: 3600, refresh_token: "r", user: { id: "u", email: "lt-00001@virginia.edu", app_metadata: { provider: "email" }, user_metadata: { note: "x".repeat(2000) } } }, now);
  assert.equal(session.expires_at, now + 3600);
  const cookies = authCookies("rwotkyakwecibdpzvcms", session);
  assert.ok(cookies.length > 1, "a realistic session is chunked");
  assert.deepEqual(cookies.map((c) => c.name), cookies.map((_, i) => `sb-rwotkyakwecibdpzvcms-auth-token.${i}`));
  assert.ok(cookies.every((c) => encodeURIComponent(c.value).length <= MAX_CHUNK_SIZE));
  assert.match(cookieHeader(cookies), /^sb-rwotkyakwecibdpzvcms-auth-token\.0=base64-/);
  const ssr = optional("@supabase/ssr");
  if (!ssr) return;
  const client = ssr.createServerClient("https://rwotkyakwecibdpzvcms.supabase.co", "publishable", { cookies: { getAll: () => cookies, setAll: () => {} } });
  const { data, error } = await client.auth.getSession();
  assert.equal(error, null);
  assert.equal(data.session?.access_token, session.access_token);
  assert.equal(data.session?.refresh_token, "r");
});

test("runner points merge into attempts, failure classes, percentiles and 10 s buckets", async () => {
  const { readPoints, readSummary, markdown } = await load("merge-results.mjs");
  const { summarizeAttempts } = await load("lib.mjs");
  const start = Date.parse("2026-12-01T15:00:00Z");
  const point = (metric, atMs, value, tags) => JSON.stringify({ type: "Point", metric, data: { time: new Date(atMs).toISOString(), value, tags } });
  const lines = [
    point("lt_apply", start + 1000, 1000, { outcome: "ok", cls: "ok", status: "200" }),
    point("lt_apply", start + 12000, 2000, { outcome: "ok", cls: "ok", status: "200" }),
    point("lt_apply", start + 15000, 5000, { outcome: "fail", cls: "thrown:http-500", status: "500" }),
    point("lt_read", start - 5000, 300, { page: "explore", outcome: "ok", status: "200" }),
    JSON.stringify({ type: "Metric", metric: "lt_apply", data: {} }),
    "not json",
  ].join("\n");
  const { apply, read } = readPoints(lines);
  assert.equal(apply.length, 3);
  assert.equal(apply[0].t, start);
  const summary = summarizeAttempts(apply, start, 10);
  assert.equal(summary.successes, 2);
  assert.deepEqual(summary.failuresByClass, { "thrown:http-500": 1 });
  assert.equal(summary.latencyAll.p50, 2000);
  assert.equal(summary.latencyAll.max, 5000);
  assert.equal(summary.secondsToLastSuccess, 12);
  assert.deepEqual(summary.timeline.map((b) => [b.second, b.sent]), [[0, 1], [10, 2]]);
  const reads = readSummary(read, start, 60);
  assert.deepEqual(reads.map((r) => [r.page, r.phase, r.requests]), [["explore", "before", 1]]);
  const md = markdown({ apply: summary, reads, mint: [{ planned: 3, minted: 3, rateLimited: 0 }], students: 3, startMs: start, rampSeconds: 60, runners: 1 });
  assert.match(md, /\| Attempts \| 3 \|/);
  assert.match(md, /`thrown:http-500` \| 1/);
});

test("a virtual student retries like the browser: busy, network and server errors retry; refusals do not", async () => {
  const lib = await load("lib.mjs");
  assert.equal(lib.retryClass("refused:WRITE_TIMEOUT:this-is-taking-longer-than-usual-try-again"), "busy");
  assert.equal(lib.retryClass("refused:WRITE_CONFLICT:someone-else-just-changed-this-try-again"), "busy");
  assert.equal(lib.retryClass("refused:AUTH_UNAVAILABLE:we-couldn-t-confirm-your-sign-in-just"), "busy");
  for (const cls of ["network:timeout", "network:1211"]) assert.equal(lib.retryClass(cls), "network");
  for (const cls of ["thrown:http-500", "thrown:http-200", "http-504:FUNCTION_INVOCATION_TIMEOUT", "http-502", "http-429"]) assert.equal(lib.retryClass(cls), "server", cls);
  // Other 4xx stop the load test (a firewall or size limit to fix, not load); see docs/loadtest.md.
  for (const cls of ["ok", lib.ALREADY_SUBMITTED_CLASS, "refused:ACTION_REFUSED:applications-are-closed-for-this-club-your-saved", "redirect:/", "action-not-found", "unparsed-200", "ok-without-application-id", "http-403:FORBIDDEN", "http-413", "http-404", "thrown:http-404"])
    assert.equal(lib.retryClass(cls), "final", cls);
  // The classifier's output for the real refusal bodies feeds retryClass unchanged.
  const busyBody = '1:{"$action":"outclass.action/v1","ok":false,"error":"This is taking longer than usual. Try again in a moment.","code":"WRITE_TIMEOUT"}';
  assert.equal(lib.retryClass(lib.classifyActionResponse({ status: 200, headers: {}, body: busyBody }).cls), "busy");
  const doneBody = '1:{"$action":"outclass.action/v1","ok":false,"error":"This application has already been submitted. Reload to see its current status.","code":"ACTION_REFUSED"}';
  assert.equal(lib.classifyActionResponse({ status: 200, headers: {}, body: doneBody }).cls, lib.ALREADY_SUBMITTED_CLASS);
});

test("submitWithRetries: backoff within the budget, already-submitted after a retry is success, final refusals stop", async () => {
  const lib = await load("lib.mjs");
  const run = (verdicts, { attemptMs = 100, random = () => 0.5 } = {}) => {
    let t = 0; const waits = [];
    const sent = [];
    const result = lib.submitWithRetries((attempt) => { sent.push(attempt); t += attemptMs; return verdicts.length ? verdicts.shift() : verdicts.last; },
      { now: () => t, sleep: (ms) => { waits.push(ms); t += ms; }, random });
    return { result, waits, sent, t };
  };
  const busy = { ok: false, cls: "refused:WRITE_TIMEOUT:this-is-taking-longer-than-usual-try-again" };
  const ok = { ok: true, cls: "ok" };
  const a = run([busy, busy, ok]);
  assert.deepEqual(a.result, { ok: true, attempts: 3, ms: 300 + 750 + 1500, cls: "ok", via: "ok" });
  assert.deepEqual(a.waits, [750, 1500]);
  const b = run([{ ok: false, cls: "network:timeout" }, { ok: false, cls: lib.ALREADY_SUBMITTED_CLASS }]);
  assert.equal(b.result.ok, true); assert.equal(b.result.via, "already-submitted"); assert.equal(b.result.attempts, 2);
  // On the first attempt "already submitted" is a real refusal (another tab or a stale page).
  const c = run([{ ok: false, cls: lib.ALREADY_SUBMITTED_CLASS }]);
  assert.equal(c.result.ok, false); assert.equal(c.result.attempts, 1);
  const closed = run([{ ok: false, cls: "refused:ACTION_REFUSED:applications-are-closed-for-this-club-your-saved" }]);
  assert.deepEqual([closed.result.ok, closed.result.attempts, closed.waits.length], [false, 1, 0]);
  const thrown = { ok: false, cls: "thrown:http-500" };
  const d = run([thrown, thrown, thrown, thrown, thrown, ok]);
  assert.deepEqual([d.result.ok, d.result.attempts, d.result.via], [false, 4, "server"]);
  // Busy forever with 30 s attempts (the per-attempt timeout) and maximal waits: gives up within budget + one attempt.
  const busyForever = []; busyForever.last = busy;
  const e = run(busyForever, { attemptMs: 30000, random: () => 0.999999 });
  assert.equal(e.result.ok, false); assert.equal(e.result.via, "busy");
  assert.ok(e.t <= lib.BUSY_RETRY_POLICY.budgetMs + lib.BUSY_RETRY_POLICY.attemptTimeoutMs, `${e.t} ms`);
  assert.ok(e.waits.every((w) => w >= 250 && w <= 20000));
});

test("the k6 script retries through submitWithRetries with a 30 s attempt timeout and records per-student metrics", () => {
  const source = require("node:fs").readFileSync(path.join(dir, "apply.k6.js"), "utf8");
  assert.match(source, /submitWithRetries\(send, \{ sleep: \(ms\) => sleep\(ms \/ 1000\) \}\)/);
  assert.match(source, /timeout: ATTEMPT_TIMEOUT/);
  assert.doesNotMatch(source, /timeout: "120s"/);
  for (const metric of ["lt_apply_eventual_success", "lt_apply_attempts", "lt_apply_time_to_success"]) assert.ok(source.includes(`"${metric}"`), metric);
  assert.match(source, /gracefulStop: "300s"/);
  // Nothing private is logged or tagged: no console call outside setup's late-start warning.
  assert.deepEqual(source.match(/console\.\w+\(/g), ["console.warn("]);
});

test("per-student points merge into eventual success, attempts and time to success", async () => {
  const { readPoints, summarizeStudents, markdown } = await load("merge-results.mjs");
  const { summarizeAttempts } = await load("lib.mjs");
  const start = Date.parse("2026-12-01T15:00:00Z");
  const point = (metric, atMs, value, tags) => JSON.stringify({ type: "Point", metric, data: { time: new Date(atMs).toISOString(), value, tags } });
  const lines = [
    point("lt_apply", start + 1000, 1000, { outcome: "fail", cls: "refused:WRITE_TIMEOUT:x", status: "200", try: "first" }),
    point("lt_apply", start + 4000, 500, { outcome: "ok", cls: "ok", status: "200", try: "retry" }),
    point("lt_apply_attempts", start + 4000, 2, { outcome: "ok", cls: "ok", via: "ok" }),
    point("lt_apply_time_to_success", start + 4000, 4000, { via: "ok" }),
    point("lt_apply_attempts", start + 9000, 3, { outcome: "ok", cls: "refused:ACTION_REFUSED:this-application-has-already-been-submitted-reload-to", via: "already-submitted" }),
    point("lt_apply_time_to_success", start + 9000, 8000, { via: "already-submitted" }),
    point("lt_apply_attempts", start + 1000, 1, { outcome: "ok", cls: "ok", via: "ok" }),
    point("lt_apply_time_to_success", start + 1000, 900, { via: "ok" }),
    point("lt_apply_attempts", start + 160000, 9, { outcome: "fail", cls: "refused:WRITE_TIMEOUT:x", via: "busy" }),
    point("lt_apply_eventual_success", start + 4000, 1, {}),
  ].join("\n");
  const { apply, students, toSuccess } = readPoints(lines);
  assert.equal(apply.length, 2); assert.equal(apply[1].retry, true);
  assert.equal(students.length, 4); assert.equal(toSuccess.length, 3);
  const s = summarizeStudents(students, toSuccess, start);
  assert.equal(s.students, 4); assert.equal(s.eventualSuccesses, 3); assert.equal(s.eventualSuccessRate, 0.75);
  assert.equal(s.firstTry, 1); assert.equal(s.afterRetries, 2); assert.equal(s.viaAlreadySubmitted, 1);
  assert.deepEqual(s.finalFailuresByClass, { "refused:WRITE_TIMEOUT:x": 1 });
  assert.equal(s.attempts.max, 9); assert.equal(s.timeToSuccess.p50, 4000); assert.equal(s.secondsToLastEventualSuccess, 9);
  const md = markdown({ apply: summarizeAttempts(apply, start, 10), perStudent: s, reads: [], mint: [], students: 4, startMs: start, rampSeconds: 60, runners: 1 });
  assert.match(md, /\| Eventually submitted \| 3 \(75\.0%\) \|/);
  assert.match(md, /Confirmed by "already submitted" on a retry \| 1 \|/);
  assert.match(md, /`refused:WRITE_TIMEOUT:x` \| 1 \|/);
});
