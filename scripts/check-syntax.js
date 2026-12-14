// Quick sanity check: parse every .js file under src/ and tests/ without
// running it. Usage: npm run check (npm test runs the unit tests themselves).
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const files = [];
function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js')) files.push(p);
  }
}
walk(path.join(__dirname, '..', 'src'));
walk(path.join(__dirname, '..', 'tests'));

let bad = 0;
for (const f of files) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (err) {
    bad++;
    process.stderr.write(String(err.stderr || err.message) + '\n');
  }
}
console.log(`${files.length - bad}/${files.length} files parse OK`);
process.exit(bad ? 1 : 0);
