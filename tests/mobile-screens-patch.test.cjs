// The iPhone Duo froze when it was turned right after Back (docs/agent-ops/decision-log.md, 2026-12-30). The fix is a patch
// to react-native-screens, which does nothing in an iOS build that links Expo's precompiled copy of the library.
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")

const mobile = path.join(__dirname, "../mobile")

test("the installed react-native-screens checks its stack again after a Back", () => {
  const root = path.dirname(require.resolve("react-native-screens/package.json", { paths: [mobile] }))
  const stack = fs.readFileSync(path.join(root, "ios/RNSScreenStack.mm"), "utf8")
  assert.match(stack, /popViewControllerAnimated:YES\];\s+\[self scheduleRecheck\];/)
})

test("iOS builds compile it instead of linking the precompiled copy", () => {
  const { expo } = JSON.parse(fs.readFileSync(path.join(mobile, "package.json"), "utf8"))
  assert.ok(expo.autolinking.ios.buildFromSource.includes("react-native-screens"))
})
