// Merges every runner's k6 points into one report: attempts, successes, failures by class,
// latency percentiles, throughput per 10 s and time to the last success, plus browsing latency
// during the surge. Reads only aggregate-safe files (no cookies or bodies are ever recorded).
// Usage: node merge-results.mjs <results-dir> <out.md> <out.json>; env LT_START_AT_MS, LT_STUDENTS.
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { percentile, summarizeAttempts } from "./lib.mjs";

export function readPoints(text) {
  const apply = [], read = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"metric":"lt_')) continue;
    let point;
    try { point = JSON.parse(line); } catch { continue; }
    if (point.type !== "Point") continue;
    const { time, value, tags = {} } = point.data;
    const recorded = Date.parse(time);
    if (point.metric === "lt_apply") apply.push({ t: recorded - value, ms: value, ok: tags.outcome === "ok", cls: tags.cls || "unknown", status: tags.status });
    else if (point.metric === "lt_read") read.push({ t: recorded - value, ms: value, ok: tags.outcome === "ok", page: tags.page || "unknown", status: tags.status });
  }
  return { apply, read };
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

export function markdown({ apply, reads, mint, students, startMs, rampSeconds, runners }) {
  const lines = [];
  lines.push("## OutClass Apply load test", "");
  lines.push(`Start ${new Date(startMs).toISOString()}, ramp ${rampSeconds} s, ${runners} runner(s), ${students} students planned.`, "");
  if (mint.length) {
    const minted = mint.reduce((s, m) => s + m.minted, 0), planned = mint.reduce((s, m) => s + m.planned, 0);
    const limited = mint.reduce((s, m) => s + m.rateLimited, 0);
    lines.push(`Sessions minted ${minted}/${planned} (Auth 429 responses while minting: ${limited}).`, "");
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
  const apply = [], read = [], mint = [];
  let runners = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    runners++;
    const folder = join(dir, entry.name);
    const points = join(folder, "points.ndjson");
    if (existsSync(points)) { const p = readPoints(readFileSync(points, "utf8")); apply.push(...p.apply); read.push(...p.read); }
    const counts = join(folder, "mint.json");
    if (existsSync(counts)) mint.push(JSON.parse(readFileSync(counts, "utf8")));
  }
  const summary = summarizeAttempts(apply, startMs, 10);
  const reads = readSummary(read, startMs, rampSeconds);
  writeFileSync(outMd, markdown({ apply: summary, reads, mint, students, startMs, rampSeconds, runners }));
  writeFileSync(outJson, JSON.stringify({ startMs, rampSeconds, students, runners, mint, apply: summary, reads }, null, 2));
  console.log(`Merged ${apply.length} apply attempts and ${read.length} page loads from ${runners} runner(s).`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
