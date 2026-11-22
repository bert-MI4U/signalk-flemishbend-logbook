'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildTimeline, mergeAutoPeriods } = require('../lib/engine');

const NOW = Date.parse('2026-11-04T12:00:00Z');
const man = [
  { time: '2026-09-22T16:45:00.000Z', engineState: 'on', engineHours: 617.3 },
  { time: '2026-09-22T17:21:00.000Z', engineState: 'off', engineHours: 618.1 },
  { time: '2026-09-22T19:07:00.000Z', engineState: 'on' },
  { time: '2026-09-22T19:32:00.000Z', engineState: 'off', engineHours: 618.3 }
];

test('manual run over midnight is one run', () => {
  const tl = buildTimeline({ manualEvents: [
    { time: '2026-11-03T22:30:00Z', engineState: 'on', engineHours: 100 },
    { time: '2026-11-04T00:15:00Z', engineState: 'off' }], base: 0, now: NOW });
  assert.strictEqual(tl.runs.length, 1);
  assert.strictEqual(tl.runs[0].hours, 1.75);
  assert.strictEqual(tl.total, 101.75);
  assert.strictEqual(tl.open.length, 0);
});

test('automatic runs cut at a log boundary are joined', () => {
  const m = mergeAutoPeriods([
    { start: '2026-11-03T22:30:00Z', end: '2026-11-03T23:59:59.9Z' },
    { start: '2026-11-04T00:00:00.5Z', end: '2026-11-04T00:15:00Z' }]);
  assert.strictEqual(m.length, 1);
  const tl = buildTimeline({ manualEvents: [], autoPeriods: m, base: 0 });
  assert.strictEqual(tl.runs[0].hours, 1.75);
});

test('two separate automatic runs stay separate', () => {
  const m = mergeAutoPeriods([
    { start: '2026-11-03T10:00:00Z', end: '2026-11-03T11:00:00Z' },
    { start: '2026-11-03T11:30:00Z', end: '2026-11-03T12:00:00Z' }]);
  assert.strictEqual(m.length, 2);
});

test('an on without an off is reported and adds no hours', () => {
  const tl = buildTimeline({ manualEvents: man.concat([{ time: '2026-11-04T10:00:00Z', engineState: 'on' }]), base: 0, now: NOW });
  assert.strictEqual(tl.open.length, 1);
  assert.strictEqual(tl.open[0].kind, 'noOff');
  assert.strictEqual(tl.open[0].recent, true);
  assert.strictEqual(tl.total, 618.3);
});

test('an old open on is not recent; a double on is reported', () => {
  const tl = buildTimeline({ manualEvents: [
    { time: '2026-10-01T10:00:00Z', engineState: 'on' },
    { time: '2026-10-02T10:00:00Z', engineState: 'on' }], base: 0, now: NOW });
  assert.deepStrictEqual(tl.open.map(o => o.kind), ['doubleOn', 'noOff']);
  assert.strictEqual(tl.open[1].recent, false);
});

test('an RPM run that matches the open on is counted and proposes its end', () => {
  const tl = buildTimeline({
    manualEvents: [{ time: '2026-10-01T10:00:00Z', engineState: 'on' }],
    autoPeriods: [{ start: '2026-10-01T10:01:00Z', end: '2026-10-01T12:00:00Z' }], base: 0, now: NOW });
  assert.strictEqual(tl.open[0].suggestEnd, '2026-10-01T12:00:00Z');
  assert.ok(tl.total > 1.9);
});

test('sensor noise under a minute is dropped', () => {
  const tl = buildTimeline({ manualEvents: [], autoPeriods: [{ start: '2026-10-24T08:12:09Z', end: '2026-10-24T08:12:19Z' }], base: 5 });
  assert.strictEqual(tl.runs.length, 0);
  assert.strictEqual(tl.total, 5);
});
