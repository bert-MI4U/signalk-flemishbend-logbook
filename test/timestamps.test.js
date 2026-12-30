'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseLogFile } = require('../lib/parser');
const {
  timestampFromSignalKState,
  timestampForLogFilename,
  nmeaDateTime
} = require('../lib/timestamps');

test('Signal K observation timestamp takes priority over reception time', () => {
  const meta = timestampFromSignalKState(
    { timestamp: '2026-06-15T12:30:00Z', $source: 'gpx-replay.XX' },
    new Date('2026-12-30T16:45:00Z')
  );
  assert.strictEqual(Date.parse(meta.observationTimestamp), Date.parse('2026-06-15T12:30:00Z'));
  assert.strictEqual(Date.parse(meta.deltaTimestamp), Date.parse('2026-06-15T12:30:00Z'));
  assert.strictEqual(Date.parse(meta.receptionTimestamp), Date.parse('2026-12-30T16:45:00Z'));
  assert.strictEqual(meta.timestampType, 'observation');
  assert.strictEqual(meta.inferred, false);
  assert.strictEqual(meta.source, 'gpx-replay.XX');
});

test('missing Signal K timestamp falls back to marked reception time', () => {
  const meta = timestampFromSignalKState(
    null,
    new Date('2026-12-30T16:45:00Z')
  );
  assert.strictEqual(Date.parse(meta.observationTimestamp), Date.parse('2026-12-30T16:45:00Z'));
  assert.strictEqual(meta.deltaTimestamp, null);
  assert.strictEqual(meta.timestampType, 'inferred');
  assert.strictEqual(meta.inferred, true);
  assert.strictEqual(meta.source, null);
});

test('historical timestamp controls log filename and generated NMEA fields', () => {
  assert.strictEqual(
    timestampForLogFilename('2026-06-15T12:30:00Z'),
    '2026-06-15'
  );
  assert.deepStrictEqual(
    nmeaDateTime('2026-06-15T12:30:00Z'),
    { hhmmss: '123000', ddmmyy: '150626' }
  );
});

test('historical prefixed RMC remains 2026-06-15 after parsing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-timestamp-'));
  const file = path.join(dir, 'nmea0183_2026-06-15.log');
  fs.writeFileSync(file,
    '2026-06-15T12:30:00Z $GPRMC,123000,A,5200.0000,N,00430.0000,E,5.0,45.0,150626,,,A\n');

  try {
    const stats = parseLogFile(file, {}, () => '');
    assert.strictEqual(stats.track.length, 1);
    assert.strictEqual(stats.track[0].time, '2026-06-15T12:30:00.000Z');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
