// Merges every runner's k6 points into one report: per student (eventual success after the
// browser's busy retries, attempts used, time from first send to success, final failure classes),
// per attempt (successes, failures by class, latency percentiles, throughput per 10 s, time to the
// last success), plus browsing latency during the surge. Reads only aggregate-safe files (no cookies or bodies are ever recorded).
// Usage: node merge-results.mjs <results-dir> <out.md> <out.json>; env LT_START_AT_MS, LT_STUDENTS.
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { percentile, summarizeAttempts } from "./lib.mjs";

export function readPoints(text) {
  const apply = [], read = [], students = [], toSuccess = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"metric":"lt_')) continue;
    let point;
    try { point = JSON.parse(line); } catch { continue; }
    if (point.type !== "Point") continue;
    const { time, value, tags = {} } = point.data;
    const recorded = Date.parse(time);
    if (point.metric === "lt_apply") apply.push({ t: recorded - value, ms: value, ok: tags.outcome === "ok", cls: tags.cls || "unknown", status: tags.status, retry: tags.try === "retry" });
    else if (point.metric === "lt_read") read.push({ t: recorded - value, ms: value, ok: tags.outcome === "ok", page: tags.page || "unknown", status: tags.status });
    // One point per student, recorded when the student's submit ended (success or giving up).
    else if (point.metric === "lt_apply_attempts") students.push({ end: recorded, attempts: value, ok: tags.outcome === "ok", cls: tags.cls || "unknown", via: tags.via || "unknown" });
    else if (point.metric === "lt_apply_time_to_success") toSuccess.push({ end: recorded, ms: value, via: tags.via || "ok" });
  }
  return { apply, read, students, toSuccess };
}

/** Per-student outcome after the browser's busy retries (apply.k6.js submitWithRetries). */
export function summarizeStudents(students, toSuccess, startMs) {
  const ok = students.filter((s) => s.ok);
  const stats = (arr) => ({ p50: percentile(arr, 50), p90: percentile(arr, 90), p95: percentile(arr, 95), p99: percentile(arr, 99), max: arr.length ? arr[arr.length - 1] : null });
  const attempts = students.map((s) => s.attempts).sort((a, b) => a - b);
  const times = toSuccess.map((s) => s.ms).sort((a, b) => a - b);
  const finalFailures = {};
  for (const s of students) if (!s.ok) finalFailures[s.cls] = (finalFailures[s.cls] || 0) + 1;
  const lastEnd = ok.length ? Math.max(...ok.map((s) => s.end)) : null;
  return {
    students: students.length, eventualSuccesses: ok.length, eventualFailures: students.length - ok.length,
    eventualSuccessRate: students.length ? ok.length / students.length : null,
    firstTry: ok.filter((s) => s.attempts === 1).length,
    afterRetries: ok.filter((s) => s.attempts > 1).length,
    viaAlreadySubmitted: ok.filter((s) => s.via === "already-submitted").length,
    attempts: stats(attempts), timeToSuccess: stats(times), finalFailuresByClass: finalFailures,
    secondsToLastEventualSuccess: lastEnd === null ? null : (lastEnd - startMs) / 1000,
  };
}

const fmt = (ms) => (ms === null || ms === undefined ? "n/a" : ms >= 10000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

export function readSummary(read, startMs, rampSeconds) {
  const phase = (r) => (r.t < startMs ? "before" : r.t < startMs + rampSeconds * 1000 ? "during" : "after");
  const groups = new Map();
  for (const r of read) {
    const key = `${r.page}|${phase(r)}`;
    const g = groups.get(key) || { page: r.page, phase: phase(r), n: 0, failed: 0, lat: [] };
    g.n++; if (!r.ok) g.failed++; g.lat.push(r.ms);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => {
    const sorted = g.lat.sort((a, b) => a - b);
    return { page: g.page, phase: g.phase, requests: g.n, failed: g.failed, p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted[sorted.length - 1] };
  }).sort((a, b) => a.page.localeCompare(b.page) || ["before", "during", "after"].indexOf(a.phase) - ["before", "during", "after"].indexOf(b.phase));
}

export function markdown({ apply, perStudent, reads, mint, students, startMs, rampSeconds, runners }) {
  const lines = [];
  lines.push("## OutClass Apply load test", "");
  lines.push(`Start ${new Date(startMs).toISOString()}, ramp ${rampSeconds} s, ${runners} runner(s), ${students} students planned.`, "");
  if (mint.length) {
    const minted = mint.reduce((s, m) => s + m.minted, 0), planned = mint.reduce((s, m) => s + m.planned, 0);
    const limited = mint.reduce((s, m) => s + m.rateLimited, 0);
    lines.push(`Sessions minted ${minted}/${planned} (Auth 429 responses while minting: ${limited}).`, "");
  }
  if (perStudent && perStudent.students) {
    const pct = (x) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
    lines.push("### Students (with the browser's busy retries)", "", "| Metric | Value |", "| --- | --- |");
    lines.push(`| Students who pressed Apply | ${perStudent.students} |`, `| Eventually submitted | ${perStudent.eventualSuccesses} (${pct(perStudent.eventualSuccessRate)}) |`);
    lines.push(`| On the first try / after retries | ${perStudent.firstTry} / ${perStudent.afterRetries} |`, `| Confirmed by "already submitted" on a retry | ${perStudent.viaAlreadySubmitted} |`);
    lines.push(`| Gave up | ${perStudent.eventualFailures} |`, `| Time from start to last eventual success | ${perStudent.secondsToLastEventualSuccess === null ? "n/a" : perStudent.secondsToLastEventualSuccess.toFixed(1) + " s"} |`, "");
    lines.push("| Per student | p50 | p90 | p95 | p99 | max |", "| --- | --- | --- | --- | --- | --- |");
    const a = perStudent.attempts, t = perStudent.timeToSuccess;
    lines.push(`| Attempts used | ${a.p50 ?? "n/a"} | ${a.p90 ?? "n/a"} | ${a.p95 ?? "n/a"} | ${a.p99 ?? "n/a"} | ${a.max ?? "n/a"} |`);
    lines.push(`| First send to success | ${fmt(t.p50)} | ${fmt(t.p90)} | ${fmt(t.p95)} | ${fmt(t.p99)} | ${fmt(t.max)} |`, "");
    const gaveUp = Object.entries(perStudent.finalFailuresByClass).sort((x, y) => y[1] - x[1]);
    if (gaveUp.length) { lines.push("| Final class of students who gave up | Count |", "| --- | --- |"); for (const [cls, n] of gaveUp) lines.push(`| \`${cls}\` | ${n} |`); lines.push(""); }
    lines.push("### Attempts", "");
  }
  lines.push("| Metric | Value |", "| --- | --- |");
  lines.push(`| Attempts | ${apply.attempts} |`, `| Successes | ${apply.successes} |`, `| Failures | ${apply.failures} |`);
  lines.push(`| Time from start to last success | ${apply.secondsToLastSuccess === null ? "n/a" : apply.secondsToLastSuccess.toFixed(1) + " s"} |`, "");
  lines.push("| Latency (send to full response) | p50 | p90 | p95 | p99 | max |", "| --- | --- | --- | --- | --- | --- |");
  for (const [label, s] of [["All attempts", apply.latencyAll], ["Successes", apply.latencySuccess]])
    lines.push(`| ${label} | ${fmt(s.p50)} | ${fmt(s.p90)} | ${fmt(s.p95)} | ${fmt(s.p99)} | ${fmt(s.max)} |`);
  lines.push("");
  const classes = Object.entries(apply.failuresByClass).sort((a, b) => b[1] - a[1]);
  lines.push("### Failures by class", "");
  if (!classes.length) lines.push("None.");
  else { lines.push("| Class | Count |", "| --- | --- |"); for (const [cls, n] of classes) lines.push(`| \`${cls}\` | ${n} |`); }
  lines.push("", "### Throughput (10 s buckets from start)", "", "| Second | Sent | OK | Failed | Completed OK | p50 | p95 |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const b of apply.timeline) lines.push(`| ${b.second} | ${b.sent} | ${b.ok} | ${b.failed} | ${b.completedOk} | ${fmt(b.p50)} | ${fmt(b.p95)} |`);
  if (reads.length) {
    lines.push("", "### Browsing during the surge", "", "| Page | Phase | Requests | Failed | p50 | p95 | max |", "| --- | --- | --- | --- | --- | --- | --- |");
    for (const r of reads) lines.push(`| ${r.page} | ${r.phase} | ${r.requests} | ${r.failed} | ${fmt(r.p50)} | ${fmt(r.p95)} | ${fmt(r.max)} |`);
  }
  lines.push("", "Database counts are in the verify job's output.", "");
  return lines.join("\n");
}

async function main() {
  const [dir, outMd, outJson] = process.argv.slice(2);
  const startMs = Number(process.env.LT_START_AT_MS);
  const rampSeconds = Number(process.env.LT_RAMP_SECONDS || 60);
  const students = Number(process.env.LT_STUDENTS || 0);
  const apply = [], read = [], mint = [], perStudent = [], toSuccess = [];
  let runners = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    runners++;
    const folder = join(dir, entry.name);
    const points = join(folder, "points.ndjson");
    if (existsSync(points)) { const p = readPoints(readFileSync(points, "utf8")); apply.push(...p.apply); read.push(...p.read); perStudent.push(...p.students); toSuccess.push(...p.toSuccess); }
    const counts = join(folder, "mint.json");
    if (existsSync(counts)) mint.push(JSON.parse(readFileSync(counts, "utf8")));
  }
  const summary = summarizeAttempts(apply, startMs, 10);
  const reads = readSummary(read, startMs, rampSeconds);
  const studentSummary = summarizeStudents(perStudent, toSuccess, startMs);
  writeFileSync(outMd, markdown({ apply: summary, perStudent: studentSummary, reads, mint, students, startMs, rampSeconds, runners }));
  writeFileSync(outJson, JSON.stringify({ startMs, rampSeconds, students, runners, mint, perStudent: studentSummary, apply: summary, reads }, null, 2));
  console.log(`Merged ${perStudent.length} students, ${apply.length} apply attempts and ${read.length} page loads from ${runners} runner(s).`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
