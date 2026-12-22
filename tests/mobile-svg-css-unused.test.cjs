// .github/audit-allowlist.json accepts GHSA-42h4-gpjh-8xhf (domutils, through react-native-svg > css-select)
// because the mobile app never loads the module that uses it, react-native-svg/css. This keeps that true.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const mobile = path.join(__dirname, '..', 'mobile'), skip = new Set(['node_modules', 'ios', 'android', '.expo', 'dist'])
const usesSvgCss = source => /react-native-svg\/(?:css|(?:src|lib)\/[^'"]*css)|\b(?:SvgCss|SvgCssUri|SvgWithCss|SvgWithCssUri|LocalSvg|WithLocalSvg)\b|['"]css-select['"]/.test(source)
function* sources(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) { if (!skip.has(entry.name)) yield* sources(path.join(dir, entry.name)) }
    else if (/\.[cm]?[jt]sx?$/.test(entry.name)) yield path.join(dir, entry.name)
  }
}
test('the mobile app never loads react-native-svg/css, the only path to css-select and domutils', () => {
  const files = [...sources(mobile)]
  assert.ok(files.some(file => fs.readFileSync(file, 'utf8').includes('react-native-svg')), 'the scan reaches the app’s SVG code')
  assert.deepEqual(files.filter(file => usesSvgCss(fs.readFileSync(file, 'utf8'))).map(file => path.relative(mobile, file)), [],
    'SVG CSS support loads domutils; fix GHSA-42h4-gpjh-8xhf before using it')
  assert.ok(usesSvgCss("import { SvgCss } from 'react-native-svg/css'"))
  assert.equal(usesSvgCss("import Svg, { Path } from 'react-native-svg'"), false)
})
