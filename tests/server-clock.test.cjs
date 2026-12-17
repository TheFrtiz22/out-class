// Deadlines on screen follow the server's clock as this device can best tell it (lib/server-clock.ts).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

function load() {
  const m = { exports: {} };
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync('lib/server-clock.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(require, m, m.exports);
  return m.exports;
}
const MIN = 60_000;

test('a device clock 6 minutes fast or slow reads the server time once a reading arrives', () => {
  const { createServerClock } = load();
  for (const skew of [6 * MIN, -6 * MIN]) {
    let device = 1_000_000 + skew;
    const clock = createServerClock(() => device);
    assert.equal(clock.known(), false);
    clock.observe(1_000_000);
    assert.equal(clock.known(), true);
    assert.equal(clock.now(), 1_000_000);
    device += 90_000;
    assert.equal(clock.now(), 1_090_000, 'runs on from the reading');
  }
});

test('a device clock corrected mid-session keeps the server time, so nothing closes early', () => {
  const { createServerClock, deadlinePassed } = load();
  let wall = 1_000_000 - 6 * MIN, steady = 50; // a phone 6 minutes slow
  const clock = createServerClock(() => wall, () => steady);
  clock.observe(1_000_000);
  wall += 6 * MIN; // the phone's clock is set right; the steady clock does not jump
  assert.equal(clock.now(), 1_000_000);
  assert.equal(clock.offset(), 0);
  assert.equal(deadlinePassed(new Date(1_030_000), clock.now(), clock.known()), false, '30 s before closing is still open');
  steady += 30_000; wall += 30_000;
  assert.equal(deadlinePassed(new Date(1_030_000), clock.now(), clock.known()), true, 'closed at the server deadline');
});

test('the closest reading wins: a later, slower-delivered reading does not pull the clock back', () => {
  const { createServerClock } = load();
  let device = 0;
  const clock = createServerClock(() => device);
  clock.observe(5_000, 2_000); // offset 3 s
  assert.equal(clock.observe(5_000, 4_000), false, 'seen 2 s later: an older view of the server, ignored');
  assert.equal(clock.offset(), 3_000);
  assert.equal(clock.observe(9_000, 4_000), true, 'a closer reading moves it forward');
  assert.equal(clock.offset(), 5_000);
  for (const bad of [null, undefined, 'not a date', Number.NaN]) assert.equal(clock.observe(bad), false);
  assert.equal(clock.offset(), 5_000);
  assert.equal(clock.observe(new Date(20_000), 10_000), true, 'Date and ISO strings are readings too');
  assert.equal(clock.observe(new Date(30_000).toISOString(), 10_000), true);
  assert.equal(clock.offset(), 20_000);
});

test('listeners hear a new offset after the current render, and stop when unsubscribed', async () => {
  const { createServerClock } = load();
  const clock = createServerClock(() => 0);
  let calls = 0;
  const stop = clock.subscribe(() => { calls++ });
  clock.observe(1_000);
  assert.equal(calls, 0, 'not during the render that took the reading');
  await Promise.resolve();
  assert.equal(calls, 1);
  stop();
  clock.observe(2_000);
  await Promise.resolve();
  assert.equal(calls, 1);
});

test('a deadline is passed at and after the server time, never on the device clock alone', () => {
  const { deadlinePassed } = load();
  const deadline = new Date(1_000_000);
  assert.equal(deadlinePassed(deadline, 999_000, true), false, 'one second before');
  assert.equal(deadlinePassed(deadline, 1_000_000, true), true, 'at closing');
  assert.equal(deadlinePassed(deadline, 1_001_000, true), true, 'one second after');
  assert.equal(deadlinePassed(deadline.toISOString(), 1_001_000, true), true);
  assert.equal(deadlinePassed(deadline, 2_000_000, false), false, 'unknown server time: the server decides on submit');
  assert.equal(deadlinePassed(null, 2_000_000, true), false);
  assert.equal(deadlinePassed('not a date', 2_000_000, true), false);
});

test('deadline views read the server clock, not Date.now()', () => {
  const card = fs.readFileSync('components/applications/application-management-card.tsx', 'utf8');
  const form = fs.readFileSync('components/applications/application-form.tsx', 'utf8');
  assert.doesNotMatch(card, /Date\.now\(\)/);
  assert.match(card, /deadlinePassed\(/);
  assert.doesNotMatch(form, /applicationAvailability\(/, 'the form does not decide on the device clock');
  assert.match(form, /deadlinePassed\(application\.club\.applicationDeadline, now\)/);
  assert.match(fs.readFileSync('components/views/application-tracker-view.tsx', 'utf8'), /<ApplicationManagementCard [^\n]*now=\{now\}/);
  assert.match(fs.readFileSync('components/app-shell.tsx', 'utf8'), /useServerAnchoredNow\(serverNow, false\)/);
  assert.match(fs.readFileSync('components/club-workspace.tsx', 'utf8'), /serverClock\.observe\(overviewReadAt\)/);
});
