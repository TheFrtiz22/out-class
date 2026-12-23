// `pnpm run test`: the unit suites, with decision release on unless the caller already set it.
// Suites here exercise release itself; tests/decision-release*.test.cjs set the switch themselves
// (lib/decision-release.ts, docs/decision-release.md). A Node runner so the default works in any
// npm script shell, cmd.exe included. Extra arguments replace the default file pattern.
"use strict";
const { spawnSync } = require("node:child_process");
const files = process.argv.slice(2);
const env = { ...process.env };
if (env.OUTCLASS_DECISION_RELEASE_ENABLED === undefined) env.OUTCLASS_DECISION_RELEASE_ENABLED = "true";
const result = spawnSync(process.execPath, ["--test", ...(files.length ? files : ["tests/*.test.cjs"])], { stdio: "inherit", env });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
