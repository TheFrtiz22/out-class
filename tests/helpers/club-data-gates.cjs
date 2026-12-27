/**
 * Finds every server action and route handler that reads an uploaded club sheet or builds a club data
 * download, and reports which of the two gates each one can reach the data without:
 *   switch      `if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw …` (or isFeatureEnabled)
 *   permission  `await requireClubPermission/authorizeClubTransaction(…, caps)` where caps always include
 *               one of OWNER_DELEGATED_PERMISSIONS
 *
 * It reads the source (TypeScript AST) and follows references between files, so parsing a sheet in a
 * helper does not hide it. A gate counts only on the path that reaches the data: one inside an `if`
 * covers that branch alone. Anything it cannot read counts as missing, never as present.
 */
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '../..');
const K = ts.SyntaxKind;
// Building blocks of a sheet upload or a download, wherever they are called from.
const DATA_FUNCTIONS = { 'lib/csv.ts': ['parseCsvRecords', 'toCsv', 'csvCell', 'csvFilename', 'exportFilename'], 'lib/xlsx.ts': ['buildWorkbook'] };
// Every builder here returns the rows of a club export, whatever format the caller writes them in.
const EXPORT_BUILDERS = 'lib/club-exports.ts';
const SHEET_PACKAGES = /^(papaparse|csv-parse|csv-parser|csv-stringify|fast-csv|@fast-csv\/.*|csvtojson|xlsx|exceljs|read-excel-file|write-excel-file|node-xlsx)(\/|$)/;
const SHEET_TEXT = /\.(csv|tsv|xlsx?)\b|text\/csv|spreadsheetml|ms-excel/i;
// Tables that hold an uploaded sheet: saving to one is an upload, even when the browser parsed the file.
const UPLOAD_TABLES = new Set(['rosterImport', 'interviewScheduleImport', 'importedApplication']);
const PERMISSION_GATES = { requireClubPermission: 1, authorizeClubTransaction: 3 }; // name → index of the permissions argument
const GATE_FILES = { requireClubPermission: 'utils/auth.ts', authorizeClubTransaction: 'lib/club-transaction-authorization.ts', clubHasFeature: 'utils/club-features.ts', isFeatureEnabled: 'lib/club-features.ts' };
const PER_ITEM = new Set(['map', 'flatMap', 'forEach', 'filter', 'some', 'every', 'find', 'reduce']);
const GATES = ['switch', 'permission'];

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walkFiles(file, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(file);
  }
  return out;
}

const parsed = new Map();
const parse = (file, text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
/**
 * `overlay` replaces or adds files ({ path: source }) so the checks can be tested on changed code.
 * `only` limits the entry points examined to one file; without it every action and API route is.
 */
function analyze(overlay = {}, only) {
  const modules = new Map(), values = new Map(), reports = new Map();
  const read = file => file in overlay ? overlay[file] : fs.readFileSync(path.join(ROOT, file), 'utf8');
  const exists = file => file in overlay || (fs.existsSync(path.join(ROOT, file)) && fs.statSync(path.join(ROOT, file)).isFile());
  function resolve(from, spec) {
    const base = spec.startsWith('@/') ? spec.slice(2) : spec.startsWith('.') ? path.posix.join(path.posix.dirname(from), spec) : null;
    return base === null ? null : [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(f => /\.tsx?$/.test(f) && exists(f)) ?? null;
  }

  function load(file) {
    if (modules.has(file)) return modules.get(file);
    if (!(file in overlay) && !parsed.has(file)) parsed.set(file, parse(file, read(file)));
    const source = file in overlay ? parse(file, overlay[file]) : parsed.get(file);
    // units: top-level functions and constants. imports/exports: local or public name → where it comes from.
    const m = { file, units: new Map(), imports: new Map(), exports: new Map(), stars: [] };
    modules.set(file, m);
    for (const s of source.statements) {
      const exported = s.modifiers?.some(x => x.kind === K.ExportKeyword), isDefault = s.modifiers?.some(x => x.kind === K.DefaultKeyword);
      if (ts.isImportDeclaration(s) && s.importClause && !s.importClause.isTypeOnly) {
        const from = s.moduleSpecifier.text, c = s.importClause;
        if (c.name) m.imports.set(c.name.text, { from, name: 'default' });
        if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) m.imports.set(c.namedBindings.name.text, { from, name: '*' });
        else for (const e of c.namedBindings?.elements ?? []) if (!e.isTypeOnly) m.imports.set(e.name.text, { from, name: (e.propertyName ?? e.name).text });
      } else if (ts.isExportDeclaration(s) && !s.isTypeOnly) {
        const from = s.moduleSpecifier?.text;
        if (!s.exportClause) m.stars.push(from);
        else if (ts.isNamedExports(s.exportClause)) for (const e of s.exportClause.elements) if (!e.isTypeOnly) m.exports.set(e.name.text, { from, name: (e.propertyName ?? e.name).text });
      } else if (ts.isExportAssignment(s)) { m.units.set('default', s.expression); m.exports.set('default', { name: 'default' }); }
      else if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) {
        const name = s.name?.text ?? 'default';
        m.units.set(name, s);
        if (exported) m.exports.set(isDefault ? 'default' : name, { name });
      } else if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) {
        const names = ts.isIdentifier(d.name) ? [d.name.text] : d.name.elements.filter(e => e.name && ts.isIdentifier(e.name)).map(e => e.name.text);
        for (const name of names) if (d.initializer) { m.units.set(name, d.initializer); if (exported) m.exports.set(name, { name }); }
      }
    }
    return m;
  }

  /** Where an exported name is defined: { file, name }, or { external, name } for a package. */
  function fromExport(file, name, seen = new Set()) {
    if (seen.has(`${file}#${name}`)) return null;
    seen.add(`${file}#${name}`);
    const m = load(file), e = m.exports.get(name);
    if (e) return e.from ? fromImport(file, e, seen) : fromLocal(file, e.name, seen);
    for (const star of m.stars) { const target = resolve(file, star), hit = target && fromExport(target, name, seen); if (hit) return hit; }
    return null;
  }
  function fromImport(file, { from, name }, seen) {
    const target = resolve(file, from);
    return target ? fromExport(target, name, seen) : from.startsWith('@/') || from.startsWith('.') ? null : { external: from, name };
  }
  function fromLocal(file, name, seen) {
    const m = load(file);
    if (m.units.has(name)) return { file, name };
    return m.imports.has(name) ? fromImport(file, m.imports.get(name), seen) : null;
  }

  const isReference = id => {
    const p = id.parent;
    return !((ts.isPropertyAccessExpression(p) && p.name === id) || (ts.isPropertyAssignment(p) && p.name === id) || ts.isTypeNode(p)
      || ts.isTypeQueryNode?.(p) || (ts.isVariableDeclaration(p) && p.name === id) || (ts.isParameter(p) && p.name === id) || ts.isBindingElement(p));
  };
  /** A name declared inside the function (parameter or local) hides a top-level one. */
  function shadow(id, unit) {
    for (let n = id.parent; n; n = n.parent) {
      if (ts.isFunctionLike(n)) for (const p of n.parameters) if (binds(p.name, id.text)) return p;
      const statements = ts.isBlock(n) || ts.isCaseOrDefaultClause(n) ? n.statements : ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) ? [n.initializer] : [];
      for (const s of statements) {
        const list = s && (ts.isVariableStatement(s) ? s.declarationList : ts.isVariableDeclarationList(s) ? s : null);
        for (const d of list?.declarations ?? []) if (binds(d.name, id.text)) return d;
        if (s && ts.isFunctionDeclaration(s) && s.name?.text === id.text) return s;
      }
      if (n === unit) return null;
    }
    return null;
  }
  const binds = (name, text) => ts.isIdentifier(name) ? name.text === text : name.elements.some(e => e.name && binds(e.name, text));

  /** Branches, loops, handlers and callbacks around `node` that may not run, up to `unit`. */
  function branches(node, unit) {
    const out = [];
    for (let n = node; n !== unit && n.parent; n = n.parent) {
      const p = n.parent;
      if ((ts.isIfStatement(p) && n !== p.expression) || (ts.isConditionalExpression(p) && n !== p.condition) || ts.isCatchClause(p) || ts.isCaseOrDefaultClause(p)
        || (ts.isBinaryExpression(p) && n === p.right && [K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken].includes(p.operatorToken.kind))
        || ((ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p) || ts.isWhileStatement(p)) && n === p.statement)
        || (ts.isCallExpression(p) && p.arguments.includes(n) && ts.isPropertyAccessExpression(p.expression) && PER_ITEM.has(p.expression.name.text))
        || ts.isFunctionDeclaration(n) || (ts.isVariableDeclaration(p) && (ts.isArrowFunction(n) || ts.isFunctionExpression(n)))) out.push(n);
    }
    return out;
  }
  const covers = (gate, node, unit) => { const around = new Set(branches(node, unit)); return branches(gate, unit).every(b => around.has(b)); };

  /** The live value of an exported constant (permission lists), from the real module. */
  function valueOf(file, name) {
    if (!values.has(file)) {
      const mod = { exports: {} };
      values.set(file, mod.exports);
      const js = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
      new Function('require', 'module', 'exports', js)(spec => {
        const target = resolve(file, spec);
        if (!target) return require(spec);
        valueOf(target, '');
        return values.get(target);
      }, mod, mod.exports);
      values.set(file, mod.exports);
    }
    return values.get(file)[name];
  }
  const delegated = new Set(valueOf('lib/permissions.ts', 'OWNER_DELEGATED_PERMISSIONS'));

  /** Whether a permissions argument always includes a president-only permission. */
  function presidentOnly(node, file, unit, depth = 0) {
    if (!node || depth > 12) return false;
    const next = n => presidentOnly(n, file, unit, depth + 1);
    if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression?.(node) || ts.isSpreadElement(node)) return next(node.expression);
    if (ts.isStringLiteralLike(node)) return delegated.has(node.text);
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(next);
    if (ts.isConditionalExpression(node)) return next(node.whenTrue) && next(node.whenFalse);
    if (ts.isNewExpression(node) && node.expression.getText() === 'Set') return next(node.arguments?.[0]);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['map', 'flatMap'].includes(node.expression.name.text)) {
      const fn = node.arguments[0];
      return !!fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body) && next(fn.body);
    }
    if (ts.isElementAccessExpression(node)) { // a table of permission lists: every entry must include one
      if (!ts.isIdentifier(node.expression) || shadow(node.expression, unit)) return false;
      const at = fromLocal(file, node.expression.text), table = at?.file?.startsWith('lib/') ? valueOf(at.file, at.name) : null;
      const lists = table && typeof table === 'object' ? Object.values(table) : [];
      return lists.length > 0 && lists.every(list => Array.isArray(list) && list.some(p => delegated.has(p)));
    }
    if (ts.isIdentifier(node)) {
      const local = shadow(node, unit);
      if (local) return ts.isVariableDeclaration(local) && ts.isIdentifier(local.name) && !!(local.parent.flags & ts.NodeFlags.Const) && next(local.initializer);
      const at = fromLocal(file, node.text);
      return !!at?.file && presidentOnly(load(at.file).units.get(at.name), at.file, null, depth + 1);
    }
    return false;
  }

  const isGate = (at, name) => at?.file === GATE_FILES[name] && at.name === name;
  /** `if (!(await call)) throw` or `return`: the switch answer is awaited and refuses. */
  function refuses(call) {
    let n = call, negated = false;
    for (; !ts.isIfStatement(n.parent); n = n.parent) {
      const p = n.parent;
      if (ts.isPrefixUnaryExpression(p) && p.operator === K.ExclamationToken) { if (negated) return false; negated = true; }
      else if (!ts.isParenthesizedExpression(p) && !ts.isAwaitExpression(p) && !(ts.isBinaryExpression(p) && p.operatorToken.kind === K.BarBarToken && negated)) return false;
    }
    if (n.parent.expression !== n || !negated) return false;
    const then = n.parent.thenStatement, last = ts.isBlock(then) ? then.statements.at(-1) : then;
    return !!last && (ts.isThrowStatement(last) || ts.isReturnStatement(last));
  }

  /** { data: [{ what, missing }], gates } for one top-level function or constant. */
  function report(file, name, stack = []) {
    const key = `${file}#${name}`;
    if (reports.has(key)) return reports.get(key);
    const unit = load(file).units.get(name), empty = { data: [], gates: new Set() };
    if (!unit || stack.includes(key)) return empty;
    const data = [], gates = [];
    (function visit(node) {
      if (ts.isTypeNode(node)) return;
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isRegularExpressionLiteral(node))
        // A regular expression writes the dot as "\." and may list several endings.
        && SHEET_TEXT.test(node.text.replace(/\\/g, '').replace(/\.\((?:\?:)?/g, '.'))) data.push({ node, what: 'sheet file type', missing: GATES });
      if (ts.isCallExpression(node) && node.expression.kind === K.ImportKeyword && SHEET_PACKAGES.test(node.arguments[0]?.text ?? '')) data.push({ node, what: node.arguments[0].text, missing: GATES });
      if (ts.isPropertyAccessExpression(node) && ['create', 'createMany', 'createManyAndReturn', 'upsert'].includes(node.name.text)
        && ts.isPropertyAccessExpression(node.expression) && UPLOAD_TABLES.has(node.expression.name.text)) data.push({ node, what: node.expression.name.text, missing: GATES });
      if (ts.isIdentifier(node) && isReference(node) && !shadow(node, unit)) {
        let at = fromLocal(file, node.text);
        const imported = load(file).imports.get(node.text);
        if (imported?.name === '*' && ts.isPropertyAccessExpression(node.parent)) at = fromImport(file, { from: imported.from, name: node.parent.name.text });
        const call = ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : null;
        const permission = Object.keys(PERMISSION_GATES).find(g => isGate(at, g));
        if (at?.external) { if (SHEET_PACKAGES.test(at.external)) data.push({ node, what: at.external, missing: GATES }); }
        else if (permission) {
          if (call && (ts.isAwaitExpression(call.parent) || ts.isReturnStatement(call.parent)) && presidentOnly(call.arguments[PERMISSION_GATES[permission]], file, unit)) gates.push({ node, gate: 'permission' });
        } else if (isGate(at, 'clubHasFeature') || isGate(at, 'isFeatureEnabled')) {
          const feature = call?.arguments.at(-1);
          if (feature && ts.isStringLiteralLike(feature) && feature.text === 'csvExport' && refuses(call)
            && (at.name === 'isFeatureEnabled' || ts.isAwaitExpression(call.parent))) gates.push({ node, gate: 'switch' });
        } else if (at) {
          if (DATA_FUNCTIONS[at.file]?.includes(at.name) || (at.file === EXPORT_BUILDERS && file !== at.file && isFunction(at))) data.push({ node, what: at.name, missing: GATES });
          else if (at.file !== file || at.name !== name) {
            const inner = report(at.file, at.name, [...stack, key]);
            for (const d of inner.data) data.push({ node, what: d.what, missing: d.missing });
            // Handing a function over does not run it; calling it (awaited or returned) does.
            if (call && (ts.isAwaitExpression(call.parent) || ts.isReturnStatement(call.parent) || ts.isArrowFunction(call.parent))) for (const gate of inner.gates) gates.push({ node, gate });
            // Working on rows a sheet module already parsed is still that upload (a confirm step).
            if (file.startsWith('actions/') && isSheetModule(at.file) && isFunction(at)) data.push({ node, what: at.name, missing: GATES });
          }
        }
      }
      ts.forEachChild(node, visit);
    })(unit);
    const result = {
      data: data.map(d => ({ what: d.what, missing: d.missing.filter(g => !gates.some(x => x.gate === g && covers(x.node, d.node, unit))) })),
      gates: new Set(gates.filter(g => branches(g.node, unit).length === 0).map(g => g.gate)),
    };
    // Many references repeat the same fact; keep one of each.
    result.data = [...new Map(result.data.map(d => [`${d.what}:${d.missing}`, d])).values()];
    if (!stack.length || !result.data.length) reports.set(key, result);
    return result;
  }
  const isFunction = at => { const u = load(at.file).units.get(at.name); return !!u && (ts.isFunctionDeclaration(u) || ts.isArrowFunction(u) || ts.isFunctionExpression(u)); };
  function isSheetModule(file) {
    return file.startsWith('lib/') && [...load(file).imports].some(([, i]) => i.name === 'parseCsvRecords' && resolve(file, i.from) === 'lib/csv.ts');
  }

  const files = only ? [only] : [...new Set([...walkFiles('actions'), ...walkFiles('app/api'), ...Object.keys(overlay)])]
    .filter(f => f.startsWith('actions/') || /^app\/api\/(.*\/)?route\.tsx?$/.test(f)).sort();
  const entries = {};
  for (const file of files) {
    const m = load(file), names = new Set(m.exports.keys());
    for (const star of m.stars) { const target = resolve(file, star); if (target) for (const n of load(target).exports.keys()) names.add(n); }
    for (const name of names) {
      const at = fromExport(file, name);
      if (!at?.file) continue;
      const { data } = report(at.file, at.name);
      if (data.length) entries[`${file}#${name}`] = { uses: [...new Set(data.map(d => d.what))].sort(), missing: GATES.filter(g => data.some(d => d.missing.includes(g))) };
    }
  }
  return entries;
}

module.exports = { analyze, ROOT };
