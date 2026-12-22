// Decision release switch rule (lib/decision-release.ts): off unless exactly "true", and the
// refusal is an ActionError the leader can read. Paths are covered in decision-release-switch-native.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/communications-loader.cjs');
const release = loader({})('lib/decision-release.ts');
const { isActionError } = loader({})('lib/action-result.ts');

test('decision release is off unless the environment says exactly "true"', t => {
  const previous = process.env.OUTCLASS_DECISION_RELEASE_ENABLED;
  t.after(() => { if (previous === undefined) delete process.env.OUTCLASS_DECISION_RELEASE_ENABLED; else process.env.OUTCLASS_DECISION_RELEASE_ENABLED = previous; });
  for (const value of [undefined, '', 'false', '0', '1', 'TRUE', 'yes', ' true']) {
    if (value === undefined) delete process.env.OUTCLASS_DECISION_RELEASE_ENABLED; else process.env.OUTCLASS_DECISION_RELEASE_ENABLED = value;
    assert.equal(release.decisionReleaseEnabled(), false, String(value));
    assert.throws(() => release.assertDecisionReleaseEnabled(), error => isActionError(error) && error.code === release.DECISION_RELEASE_OFF && error.message === release.DECISION_RELEASE_OFF_MESSAGE);
  }
  process.env.OUTCLASS_DECISION_RELEASE_ENABLED = 'true';
  assert.equal(release.decisionReleaseEnabled(), true);
  assert.doesNotThrow(() => release.assertDecisionReleaseEnabled());
});

test('the refusal says why and that nothing was sent', () => {
  assert.match(release.DECISION_RELEASE_OFF_MESSAGE, /turned off/);
  assert.match(release.DECISION_RELEASE_OFF_MESSAGE, /Nothing was sent/);
  assert.deepEqual([...release.FINAL_DECISION_STATUSES].sort(), ['ACCEPTED', 'REJECTED', 'WAITLISTED']);
});
