const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), ts = require('typescript')
const { chromium } = require('playwright')

/** Bundles the real instrumentation-client.ts with the SDK's browser build, using the webpack Next ships. */
function bundleClient(dir) {
  const root = path.resolve('.')
  for (const [from, to] of [['instrumentation-client.ts', 'client.js'], ['lib/sentry-scrub.ts', 'scrub.js']])
    fs.writeFileSync(path.join(dir, to), ts.transpileModule(fs.readFileSync(from, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText)
  const next = require('next/dist/compiled/webpack/webpack')
  next.init()
  return new Promise((resolve, reject) => next.webpack({
    mode: 'production', entry: path.join(dir, 'client.js'), output: { path: dir, filename: 'out.js', publicPath: '/' }, optimization: { minimize: false }, performance: false,
    module: { rules: [{ test: /\.js$/, resolve: { fullySpecified: false } }] },
    resolve: {
      modules: ['node_modules', path.join(root, 'node_modules')], conditionNames: ['browser', 'import', 'module', 'default'], mainFields: ['browser', 'module', 'main'],
      // The Pages Router, which the app does not use, pulls Node code into the bundle.
      alias: { '@/lib/sentry-scrub': path.join(dir, 'scrub.js'), 'next/router': false },
    },
    plugins: [new next.webpack.DefinePlugin({
      'process.env.NEXT_PUBLIC_SENTRY_DSN': '"https://key@o1.ingest.sentry.io/1"', 'process.env.NEXT_PUBLIC_VERCEL_ENV': '"production"', 'process.env.NODE_ENV': '"production"', 'process.env': '({})', 'process.turbopack': 'false',
    })],
  }, (error, stats) => error || stats.hasErrors() ? reject(error ?? new Error(stats.toString({ all: false, errors: true }).slice(0, 2000))) : resolve()))
}

test('a sampled visit sends only scrubbed traces: no email, code or token from URLs, no clicked element', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-sentry-'))
  let browser
  try {
    await bundleClient(dir)
    browser = await chromium.launch({ headless: true, ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) })
    const page = await browser.newPage(), sent = []
    // Nothing reaches the network: the page, its scripts and Sentry are all answered here.
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.hostname.endsWith('sentry.io')) { sent.push(route.request().postData() ?? ''); return route.fulfill({ status: 200, body: '{}', headers: { 'access-control-allow-origin': '*' } }) }
      if (url.pathname.endsWith('.js')) return route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(dir, path.basename(url.pathname)), 'utf8') })
      if (url.pathname.startsWith('/api/')) return route.fulfill({ body: 'ok' })
      return route.fulfill({ contentType: 'text/html', body: '<button class="click-label-secret" aria-label="student@virginia.edu">Open</button><script src="/out.js"></script>' })
    })
    // Production samples 10% of page loads; this visit is always one of them.
    await page.addInitScript(() => { Math.random = () => 0 })
    await page.goto('https://out-class.test/q/sharecode?email=student@virginia.edu')
    await page.waitForFunction(() => Boolean(window.__SENTRY__))
    await page.evaluate(() => fetch('/api/resumes/x?token=invite-token-xyz'))
    await page.waitForTimeout(2500)
    // A slow click, so the browser reports an interaction timing.
    await page.evaluate(() => document.querySelector('button').addEventListener('click', () => { const start = performance.now(); while (performance.now() - start < 180); }))
    for (let click = 0; click < 2; click++) { await page.click('button'); await page.waitForTimeout(400) }
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true })); window.dispatchEvent(new Event('pagehide'))
    })
    await page.waitForTimeout(1000)
    const all = sent.join('\n'), types = [...all.matchAll(/^\{"type":"([a-z_]+)"/gm)].map(match => match[1])
    assert.ok(types.includes('transaction'), `the visit was timed: ${types}`)
    assert.ok(!types.includes('span'), 'no span is sent outside a trace, where the filter would not see it')
    for (const secret of ['student@virginia.edu', 'student%40', 'sharecode', 'invite-token-xyz', 'click-label-secret']) assert.ok(!all.includes(secret), `leaked ${secret}`)
  } finally { await browser?.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})
