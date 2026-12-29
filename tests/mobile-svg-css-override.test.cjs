const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module')
// pnpm-workspace.yaml moves react-native-svg from css-select 5 to 7 for a domutils advisory. The app doesn't use
// react-native-svg/css today, so no other test would notice if the two stopped working together.
// This runs the library's own published parser and CSS code; only its native drawing components are stubbed.
const svgDir = fs.realpathSync(path.join(__dirname, '../mobile/node_modules/react-native-svg'))
const build = path.join(svgDir, 'lib/commonjs')
const component = name => Object.assign(() => null, { displayName: name })
const native = new Proxy({}, { get: (_, name) => name === '__esModule' ? true : name === 'tags' ? new Proxy({}, { get: (_, tag) => component(tag) }) : component(String(name)) })

function loadSvg() {
  const original = Module._load
  Module._load = function (name, parent, isMain) {
    if (name === 'react-native-svg') return require(path.join(build, 'xml.js'))
    if (name === 'react-native' || (name.startsWith('.') && parent?.filename.startsWith(build))) return native
    return original.call(this, name, parent, isMain)
  }
  try { return { ...require(path.join(build, 'xml.js')), ...require(path.join(build, 'css/css.js')) } } finally { Module._load = original }
}

test('react-native-svg resolves a css-select whose domutils is patched', () => {
  const selectDir = fs.realpathSync(path.join(svgDir, '../css-select'))
  const { version } = JSON.parse(fs.readFileSync(path.join(selectDir, '../domutils/package.json'), 'utf8'))
  const [major, minor] = version.split('.').map(Number)
  assert.ok(major > 4 || (major === 4 && minor >= 1), `domutils ${version} is older than 4.1.0 (GHSA-42h4-gpjh-8xhf)`)
})

test('react-native-svg applies a <style> block to the matching elements', () => {
  const { parse, inlineStyles } = loadSvg()
  const xml = `<svg><style>.x{fill:red} #b{fill:blue} g > rect.y{stroke:green} g rect + circle{opacity:.5} path[d]{stroke-width:3} g g ellipse, [mark=v]{fill:pink} line{fill:tan}</style>
    <path id="a" class="x"/><path id="b" d="M0 0"/><g><rect id="c" class="x y"/><circle id="d"/><g><ellipse id="e"/></g></g><g><line id="f"/><circle id="g" mark="v"/></g></svg>`
  const got = {}
  const read = node => { if (node.props?.id) { const { fill, stroke, strokeWidth, opacity } = node.style ?? {}; got[node.props.id] = [fill, stroke, strokeWidth, opacity].map(v => v ?? '').join('|') }
    for (const child of node.children ?? []) if (typeof child === 'object') read(child) }
  parse(xml, document => { inlineStyles(document); read(document); return document })
  assert.deepEqual(got, { a: 'red|||', b: 'blue||3|', c: 'red|green||', d: '|||.5', e: 'pink|||', f: 'tan|||', g: 'pink|||' })
})
