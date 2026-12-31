// The app's native splash and the curtain that opens after it (mobile/src/components/launch-curtain.tsx) must be the
// same picture: the app's own canvas, and the home-screen icon's letters at the same size.
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")

const read = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8")
const tokens = require("../packages/shared/src/tokens/tokens.json")
const config = read("mobile/app.config.ts").match(/\["expo-splash-screen", \{.*\}\]/)[0]
const curtain = read("mobile/src/components/launch-curtain.tsx")
const light = tokens.nativeLight.background, dark = tokens.dark.background

test("the splash and the curtain are the app's canvas in light and dark", () => {
  assert.ok(config.startsWith(`["expo-splash-screen", { backgroundColor: "${light}"`), config)
  assert.ok(config.includes(`dark: { backgroundColor: "${dark}"`), config)
  assert.ok(curtain.includes(`light: { canvas: "${light}"`))
  assert.ok(curtain.includes(`dark: { canvas: "${dark}"`))
})

test("both draw the home-screen icon's letters at one size, from images that exist", () => {
  const icon = read("mobile/assets/icon/OutClass.icon/Assets/oc.svg")
  const letters = [...curtain.matchAll(/LETTER_[OC] = "([^"]+)"/g)].map(match => match[1])
  assert.deepEqual([...icon.matchAll(/ d="([^"]+)"/g)].map(match => match[1]), letters)
  assert.equal(config.match(/imageWidth: (\d+)/)[1], curtain.match(/const MARK = (\d+)/)[1])
  for (const [, image] of config.matchAll(/image: "\.\/([^"]+)"/g)) assert.ok(fs.existsSync(path.join(__dirname, "../mobile", image)), image)
})
