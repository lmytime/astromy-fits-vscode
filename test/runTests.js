// Minimal runner for the plain-node test scripts in this directory.
//
// Each test file is a standalone script that throws on failure, so running them in separate
// child processes keeps one crashing suite from hiding the others.
const { spawnSync } = require('child_process');
const { readdirSync } = require('fs');
const path = require('path');

const testDir = __dirname;
const files = readdirSync(testDir)
	.filter((name) => name.endsWith('.test.js'))
	.sort();

let failed = 0;
for (const file of files) {
	const result = spawnSync(process.execPath, [path.join(testDir, file)], { stdio: 'inherit' });
	const ok = result.status === 0;
	if (!ok) {
		failed += 1;
	}
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${file}`);
}

console.log(`\n${files.length - failed}/${files.length} suites passed.`);
process.exit(failed ? 1 : 0);
