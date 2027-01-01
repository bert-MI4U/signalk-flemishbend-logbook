'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const C = require('../lib/constants');
const { resolveDefaultLogDir } = require('../lib/datadir');

const root = path.join(__dirname, '..');

test('package and plugin use the Flemish Bend name', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.name, 'signalk-flemishbend-logbook');
  assert.strictEqual(pkg.signalk.displayName, 'signalk-flemishbend-logbook');
  assert.strictEqual(C.APP_NAME, 'signalk-flemishbend-logbook');
  assert.strictEqual(C.APP_TITLE_DEFAULT, 'signalk-flemishbend-logbook');
});

test('legacy display titles are recognized without changing custom titles', () => {
  for (const legacy of [
    'NMEA0183 Logger',
    'Sailing Log',
    'Sailing Log & Analysis',
    'Sailing Log & Analysis (BvH)'
  ]) {
    assert.ok(C.LEGACY_APP_TITLES.includes(legacy));
  }

  assert.ok(!C.LEGACY_APP_TITLES.includes('My Flemish Bend'));
});

test('PWA and HTML names use the new application name', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'public', 'manifest.json'), 'utf8'));
  const html = fs.readFileSync(path.join(root, 'public', 'app.html'), 'utf8');

  assert.strictEqual(manifest.name, 'signalk-flemishbend-logbook');
  assert.strictEqual(manifest.short_name, 'signalk-flemishbend-logbook');
  assert.match(html, /<title>signalk-flemishbend-logbook<\/title>/);
  assert.match(html, /id="app-title".*signalk-flemishbend-logbook/);
});

test('the previous installation\'s logbook stays in use without being moved', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-datadir-'));
  const dataDir = path.join(root, 'signalk-flemishbend-logbook');
  const own = path.join(dataDir, 'nmea0183-logs');
  const legacy = path.join(root, 'signalk-nmea0183-logger', 'nmea0183-logs');
  const resolve = () => resolveDefaultLogDir(dataDir, 'nmea0183-logs');
  try {
    assert.strictEqual(resolve().dir, own); // new installation

    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'nmea0183_2026-06-15.log'), 'x');
    assert.strictEqual(resolve().dir, legacy); // upgrade

    // A start of the renamed plugin may have left self-made files behind
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'engine-auto-runs.json'), '{}');
    assert.strictEqual(resolve().dir, legacy);

    fs.writeFileSync(path.join(own, 'voyages.json'), '[]');
    assert.deepStrictEqual(resolve(), { dir: own, usingLegacy: false, ignoredLegacyDir: legacy });
    assert.ok(fs.existsSync(path.join(legacy, 'nmea0183_2026-06-15.log')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('existing storage names and configuration keys remain unchanged', () => {
  const index = fs.readFileSync(path.join(root, 'index.js'), 'utf8');

  assert.match(index, /nmea0183-logs/);
  assert.match(index, /nmea0183_\$\{today\}/);
  assert.match(index, /notifications\.plugins\.signalk-flemishbend-logbook/);
  assert.match(index, /notifications\.plugins\.nmea0183-logger/);
  assert.match(index, /config = flattenConfig\(o \|\| \{\}\)/);
});
