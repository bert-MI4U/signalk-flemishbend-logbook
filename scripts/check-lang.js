#!/usr/bin/env node
'use strict';
// Compare every language file with English: lists missing keys, unknown keys and placeholder mismatches.
// Usage: npm run check-lang [extra-lang-dir]
const fs = require('fs');
const path = require('path');

const dirs = [path.join(__dirname, '..', 'lang')].concat(process.argv[2] ? [process.argv[2]] : []);
const dicts = {};
for (const dir of dirs) {
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const m = f.match(/^(.+)\.json$/);
    if (!m) continue;
    try { dicts[m[1]] = Object.assign(dicts[m[1]] || {}, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); }
    catch (e) { console.error(`${f}: invalid JSON — ${e.message}`); process.exitCode = 1; }
  }
}
if (!dicts.en) { console.error('lang/en.json not found'); process.exit(1); }
const ph = s => (String(s).match(/\{\d+\}/g) || []).sort().join('');
const base = Object.fromEntries(Object.entries(dicts.en).filter(([k]) => k[0] !== '_'));
for (const [code, d] of Object.entries(dicts)) {
  if (code === 'en') continue;
  const missing = Object.keys(base).filter(k => !(k in d));
  const extra = Object.keys(d).filter(k => k[0] !== '_' && !(k in base));
  const badPh = Object.keys(d).filter(k => k in base && ph(d[k]) !== ph(base[k]));
  const done = Object.keys(base).length - missing.length;
  console.log(`${code} (${d._name || '?'}): ${done}/${Object.keys(base).length} keys`);
  if (missing.length) console.log('  missing (English is shown instead):\n    ' + missing.join('\n    '));
  if (extra.length) console.log('  unknown keys (ignored):\n    ' + extra.join('\n    '));
  if (badPh.length) { console.log('  placeholders differ from English ({0}, {1}):\n    ' + badPh.join('\n    ')); process.exitCode = 1; }
}
