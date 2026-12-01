// Pure helpers shared by the k6 script (apply.k6.js) and the Node steps. No Node or k6 imports,
// so the same file runs in both and under `node --test` (tests/loadtest-harness.test.cjs).

/**
 * The Next-Router-State-Tree a browser on /club/<slug> sends, after Next 15's
 * prepareFlightRouterStateForRequest strips client-only data: app/layout.tsx (root) >
 * app/(workspace)/layout.tsx > club > [clubId] > page.
 */
export function clubRouterStateTree(slug) {
  const page = ["__PAGE__", {}, null, null];
  const param = [["clubId", slug, "d"], { children: page }, null, null];
  const club = ["club", { children: param }, null, null];
  const group = ["(workspace)", { children: club }, null, null];
  return ["", { children: group }, null, null, true];
}

/** The header value exactly as the browser encodes it. */
export function routerStateHeader(slug) {
  return encodeURIComponent(JSON.stringify(clubRouterStateTree(slug)));
}

/**
 * React's encodeReply for plain JSON arguments: a JSON string in which every string that starts
 * with "$" gets one more "$". The browser sends it as text/plain;charset=UTF-8.
 */
export function encodeActionBody(args) {
  return JSON.stringify(args, (_key, value) => (typeof value === "string" && value[0] === "$" ? "$" + value : value));
}

const header = (headers, name) => {
  if (!headers) return "";
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) if (key.toLowerCase() === wanted) return String(headers[key]);
  return "";
};

/** A short, stable class for an app message: lower-case words, no ids or numbers. */
export function messageClass(message) {
  return String(message || "").toLowerCase().replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "id").replace(/\d+/g, "n")
    .replace(/[^a-z ]+/g, " ").trim().split(/\s+/).slice(0, 8).join("-") || "empty";
}

/**
 * Classifies a submitApplication response. Server Actions answer 200 even when the app refuses:
 * lib/action-result.ts returns { $action: "outclass.action/v1", ok, data | error+code }, serialized
 * in the RSC stream. Thrown (non-ActionError) failures come back as a 500 RSC error with a digest.
 * Returns { ok, cls } where cls is safe to aggregate (never contains a body, token or id).
 */
export function classifyActionResponse({ status, headers, body, errorCode, error }) {
  if (!status) {
    if (errorCode === 1050 || /timeout/i.test(String(error || ""))) return { ok: false, cls: "network:timeout" };
    return { ok: false, cls: `network:${errorCode || "error"}` };
  }
  const vercelError = header(headers, "x-vercel-error");
  if (vercelError) return { ok: false, cls: `http-${status}:${vercelError}` };
  if (header(headers, "x-nextjs-action-not-found") === "1") return { ok: false, cls: "action-not-found" };
  const redirect = header(headers, "x-action-redirect");
  if (redirect) return { ok: false, cls: `redirect:${redirect.split(";")[0].split("?")[0]}` };
  const text = typeof body === "string" ? body : "";
  const result = text.match(/"\$?\$action":"outclass\.action\/v1","ok":(true|false)/);
  if (status === 200 && result) {
    if (result[1] === "true") return /"applicationId":"[0-9a-f-]{36}"/.test(text) ? { ok: true, cls: "ok" } : { ok: false, cls: "ok-without-application-id" };
    const rest = text.slice(result.index);
    const code = (rest.match(/"code":"([A-Za-z0-9_]+)"/) || [])[1] || "UNKNOWN";
    const message = (rest.match(/"error":"((?:[^"\\]|\\.)*)"/) || [])[1] || "";
    return { ok: false, cls: `refused:${code}:${messageClass(message)}` };
  }
  if (status >= 400 && /\bE\{"digest"|"digest":/.test(text)) return { ok: false, cls: `thrown:http-${status}` };
  if (status !== 200) return { ok: false, cls: `http-${status}` };
  if (/"digest":/.test(text)) return { ok: false, cls: "thrown:http-200" };
  return { ok: false, cls: "unparsed-200" };
}

/**
 * The browser's busy-retry policy (lib/busy-retry.ts BUSY_RETRY_POLICY), mirrored so a virtual
 * student retries exactly as the Apply form does; tests/busy-retry.test.cjs keeps the numbers equal.
 * attemptTimeoutMs is the load test's own per-request limit: the form waits as long as the request
 * runs, but a request still open after 30 s is past the 10 s pool wait and statement limits anyway.
 */
export const BUSY_RETRY_POLICY = { baseDelayMs: 1500, maxDelayMs: 20000, minDelayMs: 250, budgetMs: 150000, maxServerErrorAttempts: 4, attemptTimeoutMs: 30000 };

/** Full-jitter backoff before retry `retry` (1 = first retry), as busyRetryDelay in lib/busy-retry.ts. */
export function busyRetryDelay(retry, random = Math.random, policy = BUSY_RETRY_POLICY) {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, retry - 1));
  return Math.max(policy.minDelayMs, Math.floor(random() * ceiling));
}

/** The class of the "already submitted" refusal (APPLICATION_ALREADY_SUBMITTED_MESSAGE). */
export const ALREADY_SUBMITTED_CLASS = "refused:ACTION_REFUSED:this-application-has-already-been-submitted-reload-to";

/**
 * What the browser does with a classified response (lib/busy-retry.ts busyRetryClass):
 * "busy" for a returned busy code; "network" for no response or a timeout; "server" for a thrown
 * error (500, or a digest in a 200 stream) and a platform 5xx or 429; "final" for everything else:
 * other refusals, an auth redirect, a missing action, other 4xx (a firewall 403, a 413), an unparsed
 * or id-less 200. Narrower than the browser on purpose: the browser retries any thrown or HTTP
 * error a few times (Next rejects them all with a plain Error), but a 4xx in a load run is a harness
 * or platform setting to fix, not load, and should show as a failure class, not be hidden by retries.
 */
export function retryClass(cls) {
  if (/^refused:(WRITE_TIMEOUT|WRITE_CONFLICT|AUTH_UNAVAILABLE):/.test(cls)) return "busy";
  if (cls.startsWith("network:")) return "network";
  if (/^(thrown:http-(5\d\d|200)|http-(5\d\d|429)(:.*)?)$/.test(cls)) return "server";
  return "final";
}

/**
 * One virtual student's submit with the browser's retries. `send(attempt)` performs one request and
 * returns { ok, cls, ms }. A retry refused as already submitted means an earlier attempt committed
 * (its response was lost or timed out): the student's submission succeeded. `sleep` takes ms.
 * Returns { ok, attempts, ms (first send to final answer), cls (final class), via }.
 */
export function submitWithRetries(send, { now = Date.now, sleep, random = Math.random, policy = BUSY_RETRY_POLICY } = {}) {
  const started = now();
  let serverErrors = 0;
  for (let attempt = 1; ; attempt++) {
    const verdict = send(attempt);
    if (verdict.ok) return { ok: true, attempts: attempt, ms: now() - started, cls: verdict.cls, via: "ok" };
    if (attempt > 1 && verdict.cls === ALREADY_SUBMITTED_CLASS) return { ok: true, attempts: attempt, ms: now() - started, cls: verdict.cls, via: "already-submitted" };
    const kind = retryClass(verdict.cls);
    const give = { ok: false, attempts: attempt, ms: now() - started, cls: verdict.cls, via: kind };
    if (kind === "final") return give;
    if (kind === "server" && ++serverErrors >= policy.maxServerErrorAttempts) return give;
    const delay = busyRetryDelay(attempt, random, policy);
    if (now() - started + delay > policy.budgetMs) return give;
    sleep(delay);
  }
}

/**
 * Finds the Server Action id for an exported action name in client JavaScript. Next 15 emits
 * createServerReference("<id>", callServer, void 0, findSourceMapURL, "<name>") for every action a
 * client module imports (next-flight-server-reference-proxy-loader). Returns the distinct ids.
 */
export function findActionIds(source, name) {
  const ids = new Set();
  const pattern = new RegExp(`createServerReference\\)?\\(\\s*["']([0-9a-f]{40,})["'][^()"']{0,200}?["']${name}["']\\s*\\)`, "g");
  for (const match of source.matchAll(pattern)) ids.add(match[1]);
  return [...ids];
}

/** Nearest-rank percentile of an ascending array. */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * Aggregates apply attempts [{ t: epoch ms when sent, ms: latency, ok, cls, status }] relative to
 * the synchronized start. Buckets are by send time, in `bucketSeconds` steps.
 */
export function summarizeAttempts(attempts, startMs, bucketSeconds = 10) {
  const ok = attempts.filter((a) => a.ok);
  const lat = attempts.map((a) => a.ms).sort((a, b) => a - b);
  const okLat = ok.map((a) => a.ms).sort((a, b) => a - b);
  const stats = (arr) => ({ p50: percentile(arr, 50), p90: percentile(arr, 90), p95: percentile(arr, 95), p99: percentile(arr, 99), max: arr.length ? arr[arr.length - 1] : null });
  const failures = {};
  for (const a of attempts) if (!a.ok) failures[a.cls] = (failures[a.cls] || 0) + 1;
  const buckets = new Map();
  for (const a of attempts) {
    const b = Math.floor((a.t - startMs) / 1000 / bucketSeconds) * bucketSeconds;
    const row = buckets.get(b) || { sent: 0, ok: 0, failed: 0, latencies: [], completedOk: 0 };
    row.sent++; a.ok ? row.ok++ : row.failed++; row.latencies.push(a.ms);
    buckets.set(b, row);
  }
  for (const a of ok) {
    const b = Math.floor((a.t + a.ms - startMs) / 1000 / bucketSeconds) * bucketSeconds;
    const row = buckets.get(b) || { sent: 0, ok: 0, failed: 0, latencies: [], completedOk: 0 };
    row.completedOk++; buckets.set(b, row);
  }
  const timeline = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([second, row]) => {
    const sorted = row.latencies.sort((a, b) => a - b);
    return { second, sent: row.sent, ok: row.ok, failed: row.failed, completedOk: row.completedOk, p50: percentile(sorted, 50), p95: percentile(sorted, 95) };
  });
  const lastSuccess = ok.length ? Math.max(...ok.map((a) => a.t + a.ms)) : null;
  return {
    attempts: attempts.length, successes: ok.length, failures: attempts.length - ok.length,
    failuresByClass: failures, latencyAll: stats(lat), latencySuccess: stats(okLat), timeline,
    secondsToLastSuccess: lastSuccess === null ? null : (lastSuccess - startMs) / 1000,
  };
}
