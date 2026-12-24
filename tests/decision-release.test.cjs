// Decision release switch rule (lib/decision-release.ts): on unless the value says off ("false",
// "0", "off", "no", any case, spaces ignored), and the refusal is an ActionError the leader can
// read. Paths are covered in decision-release-switch-native.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/communications-loader.cjs');
const release = loader({})('lib/decision-release.ts');
const { isActionError } = loader({})('lib/action-result.ts');

test('decision release is on unless the environment turns it off', t => {
  const previous = process.env.OUTCLASS_DECISION_RELEASE_ENABLED;
  t.after(() => { if (previous === undefined) delete process.env.OUTCLASS_DECISION_RELEASE_ENABLED; else process.env.OUTCLASS_DECISION_RELEASE_ENABLED = previous; });
  const set = value => { if (value === undefined) delete process.env.OUTCLASS_DECISION_RELEASE_ENABLED; else process.env.OUTCLASS_DECISION_RELEASE_ENABLED = value; };
  for (const value of [undefined, '', 'true', 'TRUE', '1', 'yes', 'on', 'anything']) {
    set(value);
    assert.equal(release.decisionReleaseEnabled(), true, String(value));
    assert.doesNotThrow(() => release.assertDecisionReleaseEnabled());
  }
  for (const value of ['false', 'FALSE', ' false ', '0', 'off', 'Off', 'no']) {
    set(value);
    assert.equal(release.decisionReleaseEnabled(), false, value);
    assert.throws(() => release.assertDecisionReleaseEnabled(), error => isActionError(error) && error.code === release.DECISION_RELEASE_OFF && error.message === release.DECISION_RELEASE_OFF_MESSAGE);
  }
});

test('the refusal says why and that nothing was sent', () => {
  assert.match(release.DECISION_RELEASE_OFF_MESSAGE, /turned off/);
  assert.match(release.DECISION_RELEASE_OFF_MESSAGE, /Nothing was sent/);
  assert.deepEqual([...release.FINAL_DECISION_STATUSES].sort(), ['ACCEPTED', 'REJECTED', 'WAITLISTED']);
});
