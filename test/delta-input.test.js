'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const createPlugin = require('../index');
const { parseLogFile } = require('../lib/parser');

function fakeApp(dir) {
  const app = new EventEmitter();
  const listeners = {};
  const noop = () => {};
  Object.assign(app, {
    debug: noop, error: noop, setPluginStatus: noop, setPluginError: noop,
    getDataDirPath: () => dir,
    getPath: () => null,
    getSelfPath: () => undefined,
    streambundle: {
      getAvailablePaths: () => [],
      getSelfBus: p => ({
        onValue: fn => { listeners[p] = fn; return () => delete listeners[p]; }
      })
    }
  });
  app.push = (p, value, timestamp, $source) => listeners[p] && listeners[p]({ path: p, value, timestamp, $source });
  return app;
}

test('SignalK mode records replayed points with their own time and wind', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-delta-'));
  const app = fakeApp(dir);
  const plugin = createPlugin(app);
  plugin.start({ inputSource: 'signalk', deltaIntervalSec: 10, logAllSentences: true,
    includeTimestamp: true, apiPort: 39517 });

  const replay = (time, lat, windDir) => {
    app.push('navigation.position', { latitude: lat, longitude: 4.05 }, time);
    app.push('navigation.trip.log', lat === 51.0 ? 1852 : 3704, time, 'log.II');
    // Our own published statistic must not be logged as the instrument's trip log
    app.push('navigation.trip.log', 99999, time, 'signalk-flemishbend-logbook');
    app.push('navigation.speedOverGround', 2.5, time);
    app.push('environment.wind.speedOverGround', 5, time);
    app.push('environment.wind.directionTrue', windDir * Math.PI / 180, time);
  };
  // Back-to-back, as in an accelerated replay
  replay('2025-04-25T10:00:00.000Z', 51.0, 350);
  replay('2025-04-25T10:00:05.000Z', 51.001, 0); // inside the sample interval
  replay('2025-04-25T10:00:10.000Z', 51.002, 10);
  replay('2025-04-25T10:00:10.000Z', 51.002, 10); // repeated position
  await new Promise(resolve => setImmediate(resolve));
  plugin.stop();

  const file = path.join(dir, 'nmea0183-logs', 'nmea0183_2025-04-25.log');
  try {
    let log = '';
    for (let i = 0; i < 100 && (log.match(/MWD/g) || []).length < 2; i++) {
      await new Promise(resolve => setImmediate(resolve));
      if (fs.existsSync(file)) log = fs.readFileSync(file, 'utf8');
    }
    const times = log.split('\n').filter(l => l.includes('$GPRMC')).map(l => l.split(' ')[0]);
    assert.deepStrictEqual(times, ['2025-04-25T10:00:00.000Z', '2025-04-25T10:00:10.000Z']);
    assert.match(log, /\$IIMWD,350\.0,T,,M,9\.7,N,5\.0,M\*/);
    // Minutes below 10 keep their leading zero
    assert.match(log, /\$GPRMC,100000,A,5100\.0000,N,00403\.0000,E,/);

    const stats = parseLogFile(file, {}, () => '');
    assert.strictEqual(stats.twdAvgDeg, 0); // circular mean of 350° and 10°
    assert.strictEqual(stats.twsSeries.length, 2);
    assert.strictEqual(stats.weatherIntervals[0].measuredTWS, 9.7);
    assert.strictEqual(stats.weatherIntervals[0].measuredTWD, 0);

    // One row per track point, each with its own values
    const { rows } = parseLogFile(file, {}, () => '', { rows: true });
    assert.deepStrictEqual(rows.map(r => [r.log, r.twd, r.tws]), [[1, 350, 9.7], [2, 10, 9.7]]);
    assert.strictEqual(rows[0].dist, 0);
    assert.strictEqual(rows[1].dist, 0.12);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
