// The receipt a save or submit returns (lib/application-receipt.ts), split off a result so the rest
// can be compared exactly, with its digest checked against the answers the test expects stored.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')

const answersKey = answers => JSON.stringify(answers.filter(a => a.response !== '').map(a => [a.questionId, a.response]).sort((a, b) => a[0].localeCompare(b[0])))
const digestOf = answers => 'sha256:' + createHash('sha256').update(answersKey(answers)).digest('hex')

function splitReceipt(result, stored) {
  const { receipt, ...rest } = result
  assert.equal(receipt.submissionId, rest.applicationId)
  assert.ok(!Number.isNaN(Date.parse(receipt.serverTime)), 'server time is a date')
  if (stored) assert.equal(receipt.digest, digestOf(stored), 'the digest is of the stored answers')
  else assert.match(receipt.digest, /^sha256:[0-9a-f]{64}$/)
  return rest
}
module.exports = { splitReceipt, digestOf }
