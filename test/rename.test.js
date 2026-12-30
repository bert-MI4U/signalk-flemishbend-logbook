'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const C = require('../lib/constants');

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

test('existing storage names and configuration keys remain unchanged', () => {
  const index = fs.readFileSync(path.join(root, 'index.js'), 'utf8');

  assert.match(index, /nmea0183-logs/);
  assert.match(index, /nmea0183_\$\{today\}/);
  assert.match(index, /notifications\.plugins\.signalk-flemishbend-logbook/);
  assert.match(index, /notifications\.plugins\.nmea0183-logger/);
  assert.match(index, /config = flattenConfig\(o \|\| \{\}\)/);
});
