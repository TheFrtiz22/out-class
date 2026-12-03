// k6 load script: this runner's students press Apply (the real submitApplication Server Action,
// sent exactly as Next 15's browser router sends it) spread evenly over LT_RAMP_SECONDS, starting
// at the synchronized LT_START_AT_MS on every runner, while a background group browses
// Explore, a club page and Home. Docs: docs/loadtest.md.
//
// Input file (LT_STUDENTS_FILE, private to the runner): [{ i, club, slug, cookie, answers }].
// Output: custom metrics lt_apply (one point per attempt, tags outcome/cls/status) and lt_read
// (tags page/outcome/status), extracted from k6's JSON output by the workflow. No cookie, token
// or response body is ever logged or tagged.
import http from "k6/http";
import exec from "k6/execution";
import { sleep } from "k6";
import { SharedArray } from "k6/data";
import { Trend } from "k6/metrics";
import { classifyActionResponse, encodeActionBody, routerStateHeader } from "./lib.mjs";

const E = __ENV;
const BASE = String(E.LOADTEST_BASE_URL || "").replace(/\/$/, "");
const BYPASS = E.LOADTEST_BYPASS_SECRET;
const ACTION_ID = E.LT_ACTION_ID;
const START_AT_MS = Number(E.LT_START_AT_MS);
const RAMP = Math.max(1, Number(E.LT_RAMP_SECONDS || 60));
const READERS = Math.max(0, Number(E.LT_READERS || 0));
const LEAD = READERS ? 30 : 0; // Browsing starts 30 s early for a baseline.
const GET_PAGE = E.LT_GET_PAGE !== "false";
const CLUB_COUNT = 200;

if (!BASE || !BYPASS || !ACTION_ID || !START_AT_MS) throw new Error("LOADTEST_BASE_URL, LOADTEST_BYPASS_SECRET, LT_ACTION_ID and LT_START_AT_MS are required.");

const students = new SharedArray("students", () => JSON.parse(open(E.LT_STUDENTS_FILE)));
const SHARE = students.length;

const applyTrend = new Trend("lt_apply", true);
const readTrend = new Trend("lt_read", true);

export const options = {
  setupTimeout: "30m",
  // Default per-iteration cookie-jar reset, plus a fresh jar per request below: one VU serves
  // many students, so no Set-Cookie may ever carry over between them.
  scenarios: {
    apply: {
      executor: "constant-arrival-rate", exec: "apply",
      rate: SHARE, timeUnit: `${RAMP}s`, duration: `${RAMP}s`,
      preAllocatedVUs: Math.max(1, Math.min(SHARE, 1000)), maxVUs: Math.max(1, SHARE),
      startTime: `${LEAD}s`, gracefulStop: "180s",
    },
    ...(READERS ? {
      browse: { executor: "constant-vus", exec: "browse", vus: READERS, duration: `${LEAD + RAMP + 60}s`, gracefulStop: "30s" },
    } : {}),
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
  discardResponseBodies: false,
  insecureSkipTLSVerify: false,
};

/** Waits (once, after every VU is initialized) until LEAD seconds before the shared start. */
export function setup() {
  const wait = (START_AT_MS - LEAD * 1000 - Date.now()) / 1000;
  if (wait > 0) sleep(wait);
  else console.warn(`k6 reached the start ${(-wait).toFixed(1)}s late`);
}

const baseHeaders = (cookie) => ({ cookie, "x-vercel-protection-bypass": BYPASS });

export function apply() {
  const index = exec.scenario.iterationInTest;
  if (index >= SHARE) return;
  const student = students[index];
  const path = `/club/${student.slug}`;
  if (GET_PAGE) {
    const page = http.get(BASE + path, { headers: baseHeaders(student.cookie), jar: new http.CookieJar(), timeout: "60s", tags: { name: "apply-page" } });
    readTrend.add(page.timings.duration, { page: "apply-page", outcome: page.status === 200 ? "ok" : "fail", status: String(page.status) });
  }
  const sentAt = Date.now();
  const response = http.post(BASE + path, encodeActionBody([{ clubId: student.club, answers: student.answers }]), {
    headers: {
      ...baseHeaders(student.cookie),
      accept: "text/x-component",
      "next-action": ACTION_ID,
      "next-router-state-tree": routerStateHeader(student.slug),
      "content-type": "text/plain;charset=UTF-8",
      origin: BASE,
    },
    jar: new http.CookieJar(), redirects: 0, timeout: "120s", tags: { name: "submitApplication" },
  });
  const verdict = classifyActionResponse({ status: response.status, headers: response.headers, body: response.body, errorCode: response.error_code, error: response.error });
  // Wall time from send to full response, as the student waits for it. The JSON output's point
  // time is when this is recorded, so send time = point time - value (merge-results.mjs).
  applyTrend.add(Date.now() - sentAt, { outcome: verdict.ok ? "ok" : "fail", cls: verdict.cls, status: String(response.status) });
}

export function browse() {
  const student = students[(exec.vu.idInTest * 7919 + exec.vu.iterationInScenario) % SHARE];
  const club = `loadtest-club-${String(1 + ((exec.vu.idInTest + exec.vu.iterationInScenario) % CLUB_COUNT)).padStart(3, "0")}`;
  for (const [page, path] of [["explore", "/explore"], ["club", `/club/${club}`], ["home", "/home"]]) {
    const response = http.get(BASE + path, { headers: baseHeaders(student.cookie), jar: new http.CookieJar(), timeout: "60s", tags: { name: page } });
    readTrend.add(response.timings.duration, { page, outcome: response.status === 200 ? "ok" : "fail", status: String(response.status) });
    sleep(1 + Math.random() * 2);
  }
}

export function handleSummary(data) {
  // Aggregates only: k6's summary has no request bodies, headers or setup data (setup returns none).
  const out = {};
  out[E.LT_SUMMARY_FILE || "summary.json"] = JSON.stringify({ metrics: data.metrics, root_group: data.root_group, state: data.state });
  out.stdout = `lt_apply p95 ${data.metrics.lt_apply ? data.metrics.lt_apply.values["p(95)"] : "n/a"} ms\n`;
  return out;
}
