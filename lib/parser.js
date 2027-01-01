'use strict';
const fs = require('fs');
const zlib = require('zlib');
const readline = require('readline');
const { promisify } = require('util');
const { SmoothedChangeDetector, StateToggleDetector, LevelCrossingDetector } = require('./events');
// Checksum validation is inlined in the parse loop for speed (see below).
// lib/checksum.js is still used by index.js for outbound sentence generation.
const { TRACK_MAX_POINTS, SERIES_MAX_POINTS, STATS_SCHEMA_VERSION } = require('./constants');
const { MIN_RUN_SEC: ENGINE_MIN_RUN_SEC } = require('./engine');

// ── Language-neutral event text ───────────────────────────────────────────────
// Everything in here that used to call the caller's translator now calls neutralT,
// which only records WHICH message it is (key + arguments). Detectors keep treating
// the result as a string; decodeEventText() unpacks it into detailKey/detailArgs
// before the stats leave the parser. Translating happens when the event is shown,
// in the reader's language, so one cached stats file serves every language.
const NEUTRAL = '\u0001';
function neutralT(key, ...args) { return NEUTRAL + JSON.stringify([key, ...args]); }
function decodeEventText(ev) {
  if (ev && typeof ev.detail === 'string' && ev.detail.charCodeAt(0) === 1) {
    try {
      const [key, ...args] = JSON.parse(ev.detail.slice(1));
      ev.detailKey = key;
      if (args.length) ev.detailArgs = args;
      delete ev.detail;
    } catch (e) { /* leave as is */ }
  }
  return ev;
}

const gunzip = promisify(zlib.gunzip);

// ── Parsing helpers ──────────────────────────────────────────────

/** Safe array max — avoids stack overflow on large arrays (>10k elements). */
function arrMax(a) { let m = -Infinity; for (let i = 0; i < a.length; i++) if (a[i] > m) m = a[i]; return m; }
/** Safe array min — avoids stack overflow on large arrays (>10k elements). */
function arrMin(a) { let m = Infinity;  for (let i = 0; i < a.length; i++) if (a[i] < m) m = a[i]; return m; }

/** Circular mean of compass directions in degrees (350 and 10 average to 0, not 180). */
function meanDirection(a) {
  if (!a.length) return null;
  let x = 0, y = 0;
  for (let i = 0; i < a.length; i++) {
    x += Math.cos(a[i] * Math.PI / 180);
    y += Math.sin(a[i] * Math.PI / 180);
  }
  return Math.round(Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

/**
 * Parse NMEA lat/lon fields to decimal degrees.
 * @param {string} latS - Latitude string (DDMM.MMMM)
 * @param {string} latD - N or S
 * @param {string} lonS - Longitude string (DDDMM.MMMM)
 * @param {string} lonD - E or W
 * @returns {{lat:number, lon:number}|null}
 */
function parseLatLon(latS, latD, lonS, lonD) {
  if (!latS || !lonS || !latD || !lonD) return null;
  let lat = parseInt(latS.substring(0, 2), 10) + parseFloat(latS.substring(2)) / 60;
  if (latD === 'S') lat = -lat;
  let lon = parseInt(lonS.substring(0, 3), 10) + parseFloat(lonS.substring(3)) / 60;
  if (lonD === 'W') lon = -lon;
  if (isNaN(lat) || isNaN(lon) || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/**
 * Parse NMEA time (HHMMSS) and date (DDMMYY) to Date object.
 * @param {string} tm - Time string (HHMMSS or HHMMSS.SS)
 * @param {string} d - Date string (DDMMYY)
 * @returns {Date|null}
 */
function parseDateTime(tm, d) {
  if (!tm || tm.length < 6) return null;
  if (d && d.length >= 6) {
    let yy = parseInt(d.substring(4, 6), 10);
    yy = yy < 80 ? 2000 + yy : 1900 + yy;
    return new Date(Date.UTC(yy, parseInt(d.substring(2, 4), 10) - 1, parseInt(d.substring(0, 2), 10),
      parseInt(tm.substring(0, 2), 10), parseInt(tm.substring(2, 4), 10), parseInt(tm.substring(4, 6), 10)));
  }
  return null;
}

/** Haversine distance in nautical miles between two lat/lon points. */
function haversineNm(a, b, c, d) {
  const R = 3440.065, dL = (c - a) * Math.PI / 180, dO = (d - b) * Math.PI / 180;
  const x = Math.sin(dL / 2) ** 2 + Math.cos(a * Math.PI / 180) * Math.cos(c * Math.PI / 180) * Math.sin(dO / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

function strip(f) {
  if (!f) return '';
  const i = f.indexOf('*');
  return i >= 0 ? f.substring(0, i) : f;
}

function r2(v) { return v !== null && v !== undefined ? Math.round(v * 100) / 100 : null; }
function r1(v) { return v !== null && v !== undefined ? Math.round(v * 10) / 10 : null; }
function r0(v) { return v !== null && v !== undefined ? Math.round(v) : null; }

// ── AIS 6-bit decoder ────────────────────────────────────────────

/**
 * Decode AIS 6-bit armored payload to position data.
 * Supports message types 1, 2, 3 (Class A) and 18 (Class B).
 * @param {string} payload - AIS 6-bit encoded payload
 * @returns {{mmsi:string, lat:number, lon:number, sog:number|null, cog:number|null}|null}
 */
function parseAISPosition(payload) {
  if (!payload || payload.length < 20) return null;
  const bits = [];
  for (let i = 0; i < payload.length; i++) {
    let c = payload.charCodeAt(i) - 48;
    if (c > 40) c -= 8;
    for (let b = 5; b >= 0; b--) bits.push((c >> b) & 1);
  }
  function bitsToUint(arr, start, len) {
    let v = 0; for (let i = start; i < start + len; i++) v = v * 2 + (arr[i] || 0); return v;
  }
  function bitsToInt(arr, start, len) {
    let v = bitsToUint(arr, start, len);
    if (v >= (1 << (len - 1))) v -= (1 << len);
    return v;
  }
  const msgType = bitsToUint(bits, 0, 6);
  if ((msgType === 1 || msgType === 2 || msgType === 3) && bits.length >= 168) {
    const mmsi = bitsToUint(bits, 8, 30);
    const sog = bitsToUint(bits, 50, 10) / 10;
    const lon = bitsToInt(bits, 61, 28) / 600000;
    const lat = bitsToInt(bits, 89, 27) / 600000;
    const cog = bitsToUint(bits, 116, 12) / 10;
    if (mmsi === 0 || Math.abs(lat) > 90 || Math.abs(lon) > 180 || lat === 91 || lon === 181) return null;
    return { mmsi: String(mmsi), lat, lon, sog: sog < 102.3 ? sog : null, cog: cog < 360 ? cog : null };
  }
  if (msgType === 18 && bits.length >= 168) {
    const mmsi = bitsToUint(bits, 8, 30);
    const sog = bitsToUint(bits, 46, 10) / 10;
    const lon = bitsToInt(bits, 57, 28) / 600000;
    const lat = bitsToInt(bits, 85, 27) / 600000;
    const cog = bitsToUint(bits, 112, 12) / 10;
    if (mmsi === 0 || Math.abs(lat) > 90 || Math.abs(lon) > 180 || lat === 91 || lon === 181) return null;
    return { mmsi: String(mmsi), lat, lon, sog: sog < 102.3 ? sog : null, cog: cog < 360 ? cog : null };
  }
  return null;
}

// ── Event detectors ──────────────────────────────────────────────

function createDetectors(config, t) {
  const det = {};

  if (config.evCourseEnabled !== false) {
    det.course = new SmoothedChangeDetector({
      type: 'course', threshold: config.evCourseDeg || 30,
      bufferSize: 5, minElapsed: 10, circular: true, drift: 0.05,
      format: (prev, curr, diff) =>
        `${Math.round(prev)}° → ${Math.round(curr)}° (${diff > 0 ? '+' : ''}${Math.round(diff)}°)`
    });
  }

  if (config.evWindEnabled !== false) {
    det.wind = new SmoothedChangeDetector({
      type: 'wind', threshold: config.evWindKn || 5,
      bufferSize: 10, minElapsed: 10, circular: false, drift: 0.05,
      format: (prev, curr, diff) =>
        `TWS ${prev.toFixed(1)} → ${curr.toFixed(1)} kn (${diff > 0 ? '+' : ''}${diff.toFixed(1)})`
    });
  }

  if (config.evEngineEnabled !== false) {
    det.engine = new StateToggleDetector({
      type: 'engine', threshold: config.evEngineRpmThreshold || 100,
      debounceMs: 30000, trackDuration: true,
      formatOn: () => t('engineStarted'),
      formatOff: (_ts, dur) => t('engineStoppedDur', dur),
      formatOffNoDur: () => t('engineStopped')
    });
  }

  if (config.evBatteryEnabled !== false) {
    det.battery = new LevelCrossingDetector({
      type: 'battery', threshold: config.evBatteryLowV || 12.0, direction: 'below',
      formatCross: (val, thr, id) =>
        id ? t('batteryLowId', val.toFixed(1), thr, id) : t('batteryLow', val.toFixed(1), thr),
      formatRecover: (val, id) =>
        id ? t('batteryRecoverId', val.toFixed(1), id) : t('batteryRecover', val.toFixed(1))
    });
  }

  return det;
}

// ── DSC lookup tables ────────────────────────────────────────────

const DSC_CAT = { '00':'routine', '08':'safety', '10':'urgency', '12':'distress' };
const DSC_NATURE = {
  '00':'undesignated', '01':'fire', '02':'flooding', '03':'collision', '04':'grounding',
  '05':'capsizing', '06':'sinking', '07':'disabled', '08':'undesignated', '09':'abandoning',
  '10':'EPIRB', '11':'MOB', '12':'piracy'
};

// ── Main parser ──────────────────────────────────────────────────

/**
 * Parse an NMEA0183 log file into structured statistics.
 * Handles both plain .log and .log.gz files. Validates checksums on all $ sentences.
 * 
 * @param {string} filepath - Path to log file (.log or .log.gz)
 * @param {object} config - Plugin config (event thresholds, filters)
 * @param {function} t - Translation function t(key, ...args)
 * @param {object} [opts] - Options: {fullTrack: bool, includeAIS: bool, rows: bool}
 * @returns {object} Stats object with track, events, wind, depth, engine, AIS, DSC, etc.
 */
function parseLogFile(filepath, config, t, opts) {
  opts = opts || {};
  const content = filepath.endsWith('.gz')
    ? zlib.gunzipSync(fs.readFileSync(filepath)).toString('utf8')
    : fs.readFileSync(filepath, 'utf8');
  // Avoid filter(l => l.trim()) which creates 560k+ string objects.
  // processLines handles empty lines via the charCode check on s[0].
  const lines = content.split('\n');
  return processLines(lines, config, t, opts);
}

/**
 * Async variant of parseLogFile using streaming readline.
 * Memory-efficient for large files; non-blocking on the event loop.
 * Use this in HTTP handlers and any context where blocking matters.
 *
 * @param {string} filepath - Path to log file (.log or .log.gz)
 * @param {object} config - Plugin config
 * @param {function} t - Translation function
 * @param {object} [opts] - {fullTrack: bool, includeAIS: bool}
 * @returns {Promise<object>} Stats object (same shape as parseLogFile)
 */
async function parseLogFileAsync(filepath, config, t, opts) {
  opts = opts || {};
  const lines = [];
  if (filepath.endsWith('.gz')) {
    const buf = await fs.promises.readFile(filepath);
    const decompressed = (await gunzip(buf)).toString('utf8');
    // split without filter — processLines handles empty/invalid lines
    return processLines(decompressed.split('\n'), config, t, opts);
  } else {
    // Streaming readline for plain .log: low memory, non-blocking
    const stream = fs.createReadStream(filepath, { encoding: 'utf8', highWaterMark: 256 * 1024 });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      lines.push(line);
    }
    return processLines(lines, config, t, opts);
  }
}

/**
 * Shared line-processing logic used by both sync and async parsers.
 * Takes pre-split, trimmed lines and produces the stats object.
 * @private
 */
function processLines(lines, config, t, opts) {
  opts = opts || {};
  t = neutralT; // event texts are stored as key + args, never translated here

  // Tracking arrays and state
  const track = [], sogV = [], twsV = [], twdV = [], twaV = [], rpmE = [];
  const hasTrueWind = lines.some(l => /MWV,[^,]*,T,/.test(l)) ||
    (lines.some(l => /MWV,[^,]*,R,/.test(l)) && lines.some(l => /..VHW,/.test(l)));
  // Timestamped series for charts.
  // Collected during parsing; downsampled at end to SERIES_MAX points
  // using stride-based selection to ensure uniform time coverage.
  const sogRaw = [], twsRaw = [], awsRaw = [], twaRaw = [],
        awaRaw = [], depthRaw = [], stwRaw = [];
  const SERIES_MAX = SERIES_MAX_POINTS;
  const events = [];
  let startTime = null, endTime = null, totalDist = 0, prevPos = null;
  const intervalBuckets = {};

  const det = createDetectors(config, t);
  function emit(ev) { if (ev) events.push(ev); }

  // ── Distance gate ──────────────────────────────────────────────────────────
  // A boat lying still still produces GPS fixes that wander a few metres; summed
  // up, every fix adds distance (0.1-0.2 nm over a quiet afternoon). While the
  // boat is slow and stays inside a small circle, the wander is not counted;
  // once it leaves the circle, the real displacement is.
  const STILL_MAX_SOG_KN = 0.5, STILL_RADIUS_NM = 25 / 1852;
  let stillRef = null;
  function addTravel(prev, pos, sog) {
    const d = haversineNm(prev.lat, prev.lon, pos.lat, pos.lon);
    if (d >= 10) { stillRef = null; return; }
    const slow = sog === null || sog === undefined || isNaN(sog) || sog < STILL_MAX_SOG_KN;
    if (!slow) { stillRef = null; totalDist += d; return; }
    if (!stillRef) stillRef = { lat: prev.lat, lon: prev.lon };
    const away = haversineNm(stillRef.lat, stillRef.lon, pos.lat, pos.lon);
    if (away < STILL_RADIUS_NM) return;
    totalDist += away;
    stillRef = null;
  }

  let gpsTotal = 0, gpsInvalid = 0;
  let checksumFails = 0;
  const sentenceTypeCounts = {};
  const totalLines = lines.length;

  const aisVessels = {};
  const collectAIS = !!opts.includeAIS;

  const depthV = [];
  let shallowest = null, lastPos = null;

  const hdgV = [], rsaV = [], xteV = [];
  const hdgTimed = [];        // flat [epochMs, heading, ...] of the timed heading kind, for anchor/moored classification
  let hdgKind = null;         // HDG, HDM or HDT: only the first kind seen is timed (their offsets differ)
  let apActive = false, apSegments = [];
  let apCurrentStart = null, apCurrentMode = null;

  // Apparent wind state — set by MWV ref=R, consumed by VHW for TWS calculation
  let lastAwsKn = null, lastAwaDeg = null;
  let lastSog = null; // moving-gate fallback for AWA/TWA when STW is unreliable (e.g. fouled paddlewheel)

  const dscCalls = [];

  const currentV = [];
  let lastCurrentTime = null, ahConsumed = 0;
  const socV = [];

  // Engine sensors (ESP32 monitor or similar): coolant temperature, fuel level, runtime hour meter
  const engineTempV = [];   // °C samples (XDR ENGINE)
  const fuelLevelV = [];    // % samples (XDR FUEL)
  const runtimeV = [];      // hour-meter readings (XDR RUNTIME)

  let lastKnownTs = null;    // last RMC Date, fallback for non-prefixed logs
  let lastKnownTsStr = null; // same, as ISO string (avoids new Date().toISOString())

  // One row per track point (never downsampled) for the replay slider and table.
  // A row takes the first value logged after its fix, else a recent earlier one.
  const rows = opts.rows ? [] : null;
  const ROW_WINDOW_MS = 60000;
  const latest = {};
  let row = null, rowMs = null, rowOwn = null, depthSeen = 0;
  const isRecent = (a, b) => a === null || b === null || Math.abs(a - b) <= ROW_WINDOW_MS;
  function noteValue(key, v, ts) {
    const ms = ts ? ts.getTime() : null;
    latest[key] = { v, ms };
    if (row && !rowOwn[key] && isRecent(ms, rowMs)) { row[key] = v; rowOwn[key] = true; }
  }
  function addRow(pt, ts) {
    if (!pt.time) return;
    rowMs = ts ? ts.getTime() : null;
    rowOwn = {};
    row = { t: Date.parse(pt.time), lat: pt.lat, lon: pt.lon, sog: pt.sog, cog: pt.cog ?? null,
      dist: Math.round(totalDist * 100) / 100 };
    for (const key of ['stw', 'hdg', 'tws', 'twd', 'aws', 'awa', 'twa', 'depth', 'log']) {
      row[key] = latest[key] && isRecent(latest[key].ms, rowMs) ? latest[key].v : null;
    }
    rows.push(row);
  }

  for (const line of lines) {
    // ── Fast timestamp extraction ─────────────────────────────────────────
    // ISO timestamp is always 24 chars (2026-06-23T15:46:29.154Z) followed by space.
    // Using indexOf+slice is ~4× faster than running TS_RE on every line.
    // We carry both the raw string (tsStr) for cheap series.push({t:tsStr})
    // and a Date object (logTs) only when needed for arithmetic / detection.
    let s, logTs, tsStr;
    const sp = line.indexOf(' ');
    if (sp >= 20 && sp <= 27 && line.charCodeAt(0) >= 48) {
      tsStr = line.slice(0, sp);
      s = line.slice(sp + 1);
      // Defer Date construction — only create when actually needed below
      logTs = null; // will be created lazily via getLogTs()
    } else {
      s = line.trim ? line.trim() : line;
      tsStr = lastKnownTsStr;
      logTs = lastKnownTs;
    }

    // Lazy Date getter — avoids creating 560k Date objects for sentences
    // that only need the ISO string (series pushes)
    let _logTsCreated = (sp < 20 || sp > 27); // already set if fallback
    function getLogTs() {
      if (!_logTsCreated) {
        logTs = tsStr ? new Date(tsStr) : null;
        _logTsCreated = true;
      }
      return logTs;
    }

    const c0 = s.charCodeAt(0);
    if (c0 !== 36 && c0 !== 33) continue; // must start with '$' or '!'

    // ── AIS vessel messages: optionally collect, otherwise skip early ─────
    if (c0 === 33) {
      const isVDO = s.charCodeAt(4) === 79; // '!AIVDO...'
      if (!isVDO && !collectAIS) continue;
    }

    // ── Early skip by sentence type, read straight from the raw chars ─────
    // Chars 3-5 hold the sentence type ($AIHDG → H,D,G). Checking them here
    // avoids running the checksum and split() on ~90k skippable sentences
    // per day log (GSV/GSA/GST/VTG/TXT together are ~16% of all lines).
    if (c0 === 36 && s.length >= 6) {
      const c3 = s.charCodeAt(3), c4 = s.charCodeAt(4), c5 = s.charCodeAt(5);
      // GSV(71,83,86) GSA(71,83,65) GST(71,83,84) — all start G,S
      if (c3 === 71 && c4 === 83) {
        const k = s.substring(3, 6);
        sentenceTypeCounts[k] = (sentenceTypeCounts[k] || 0) + 1;
        continue;
      }
      // VTG(86,84,71)
      if (c3 === 86 && c4 === 84 && c5 === 71) {
        sentenceTypeCounts.VTG = (sentenceTypeCounts.VTG || 0) + 1;
        continue;
      }
      // TXT(84,88,84)
      if (c3 === 84 && c4 === 88 && c5 === 84) {
        sentenceTypeCounts.TXT = (sentenceTypeCounts.TXT || 0) + 1;
        continue;
      }
    }

    // ── Inline checksum ───────────────────────────────────────────────────
    // Same XOR as lib/checksum.js validateChecksum(), inlined to avoid a
    // function call per sentence (~370k calls per day log).
    if (c0 === 36) {
      const star = s.lastIndexOf('*');
      if (star > 0 && star + 2 < s.length) {
        let cs = 0;
        for (let i = 1; i < star; i++) cs ^= s.charCodeAt(i);
        const hi = s.charCodeAt(star + 1), lo = s.charCodeAt(star + 2);
        const exp = ((hi >= 65 ? hi - 55 : hi - 48) << 4) | (lo >= 65 ? lo - 55 : lo - 48);
        if (cs !== exp) { checksumFails++; continue; }
      }
    }

    // ── HDG/HDM/HDT: extract heading without split() ───────────────────────
    // Highest-volume sentence type (~139k/day). Only field 1 is used, so
    // indexOf beats allocating a 6-element array per sentence.
    if (s.length >= 6) {
      const c3 = s.charCodeAt(3), c4 = s.charCodeAt(4), c5 = s.charCodeAt(5);
      if (c3 === 72 && c4 === 68 && (c5 === 71 || c5 === 77 || c5 === 84)) {
        const k = s.substring(3, 6);
        sentenceTypeCounts[k] = (sentenceTypeCounts[k] || 0) + 1;
        const p1 = s.indexOf(',') + 1;
        if (p1 > 0) {
          const p2 = s.indexOf(',', p1);
          const hdg = parseFloat(p2 > 0 ? s.slice(p1, p2) : s.slice(p1));
          if (!isNaN(hdg) && hdg >= 0 && hdg < 360) {
            hdgV.push(hdg);
            if (hdgKind === null) hdgKind = k;
            if (k === hdgKind) { const lt = tsStr ? getLogTs() : null; if (lt) hdgTimed.push(lt.getTime(), hdg); }
            if (rows && k === hdgKind) noteValue('hdg', Math.round(hdg), getLogTs());
          }
        }
        continue;
      }
    }

    const f = s.split(',');
    if (f.length < 2) continue;
    const st = f[0].length >= 6 ? f[0].substring(3, 6) : f[0].substring(3);

    const stKey = f[0] === '$SKAIS' ? 'SKAIS' : st;
    sentenceTypeCounts[stKey] = (sentenceTypeCounts[stKey] || 0) + 1;

    // ── RMC ──
    if (st === 'RMC' && f.length >= 10) {
      gpsTotal++;
      if (f[2] !== 'A') { gpsInvalid++; continue; }
      const pos = parseLatLon(f[3], f[4], f[5], f[6]);
      const sog = parseFloat(f[7]);
      const cog = parseFloat(f[8]);
      const dt = parseDateTime(f[1], f[9]);
      const ts = dt || getLogTs();
      if (ts) {
        lastKnownTs = ts;
        lastKnownTsStr = ts.toISOString();
        if (!startTime || ts < startTime) startTime = ts;
        if (!endTime || ts > endTime) endTime = ts;
      }
      if (pos) {
        const pt = { lat: pos.lat, lon: pos.lon, sog: isNaN(sog) ? null : sog, cog: isNaN(cog) ? null : Math.round(cog), time: ts ? ts.toISOString() : null };
        track.push(pt);
        lastPos = pt;
        if (!isNaN(sog)) {
          sogV.push(sog);
          lastSog = sog; // used as a moving-gate fallback when STW reads 0 (e.g. paddlewheel fault)
          if (ts) sogRaw.push({ t: ts.toISOString(), v: Math.round(sog * 10) / 10 });
        }
        if (prevPos) addTravel(prevPos, pos, isNaN(sog) ? null : sog);
        prevPos = pos;
        if (rows) addRow(pt, getLogTs());
        if (ts) {
          const bucket = ts.getUTCHours();
          if (!intervalBuckets[bucket]) intervalBuckets[bucket] = { latSum: 0, lonSum: 0, count: 0, twsValues: [], twdValues: [], tempValues: [] };
          intervalBuckets[bucket].latSum += pos.lat;
          intervalBuckets[bucket].lonSum += pos.lon;
          intervalBuckets[bucket].count++;
        }
        if (det.course && !isNaN(cog) && ts) emit(det.course.feed(cog, ts));
      }
    }

    // ── GGA ──
    if (st === 'GGA' && f.length >= 10) {
      const fix = parseInt(f[6], 10);
      if (fix > 0) {
        gpsTotal++;
        const pos = parseLatLon(f[2], f[3], f[4], f[5]);
        if (pos) lastPos = { lat: pos.lat, lon: pos.lon, time: tsStr || null };
      } else { gpsTotal++; gpsInvalid++; }
    }

    // ── MWV ──
    if (st === 'MWV' && f.length >= 6) {
      const angle = parseFloat(f[1]);
      const ref = f[2];
      const speed = parseFloat(f[3]);
      const unit = f[4];
      const status = strip(f[5] || '');
      if (!isNaN(speed) && (status === 'A' || status === '')) {
        let kn = speed;
        if (unit === 'M') kn = speed * 1.94384;
        else if (unit === 'K') kn = speed * 0.539957;
        if (ref === 'T') {
          // True wind directly reported
          if (kn >= 0 && kn < 200) {
            twsV.push(kn);
            if (rows) noteValue('tws', r1(kn), getLogTs());
            if (tsStr) {
              const bucket = getLogTs().getUTCHours();
              if (intervalBuckets[bucket]) intervalBuckets[bucket].twsValues.push(kn);
              twsRaw.push({ t: tsStr, v: r1(kn) });
            }
            if (det.wind && tsStr) emit(det.wind.feed(kn, getLogTs()));
          }
          if (!isNaN(angle)) {
            twaV.push(angle);
            if (rows) noteValue('twa', Math.round(angle), getLogTs());
            if (tsStr) twaRaw.push({ t: tsStr, v: Math.round(angle) });
          }
        } else if (ref === 'R') {
          const signedAwa = !isNaN(angle) ? (angle > 180 ? angle - 360 : angle) : null;
          lastAwsKn = kn;
          lastAwaDeg = signedAwa !== null ? signedAwa : null;
          if (rows) {
            noteValue('aws', r1(kn), getLogTs());
            if (signedAwa !== null) noteValue('awa', Math.round(signedAwa), getLogTs());
          }
          if (tsStr) {
            awsRaw.push({ t: tsStr, v: r1(kn) });
          }
        }
      }
    }

    // ── VHW: water speed (and heading) — calculate TWS from apparent wind ──
    if (st === 'VHW' && f.length >= 7) {
      const stw = parseFloat(f[5]); // knots
      if (!isNaN(stw) && stw >= 0 && stw < 50) {
        if (tsStr) stwRaw.push({ t: tsStr, v: r1(stw) });
        if (rows) noteValue('stw', r1(stw), getLogTs());
      }
      if (!isNaN(stw) && stw >= 0 && stw < 50 && lastAwsKn !== null && lastAwaDeg !== null) {
        const awaRad = lastAwaDeg * Math.PI / 180;
        const tws = Math.sqrt(
          lastAwsKn * lastAwsKn + stw * stw - 2 * lastAwsKn * stw * Math.cos(awaRad)
        );
        if (tws >= 0 && tws < 200) {
          twsV.push(tws);
          if (rows) noteValue('tws', r1(tws), getLogTs());
          if (tsStr) {
            const bucket = getLogTs().getUTCHours();
            if (intervalBuckets[bucket]) intervalBuckets[bucket].twsValues.push(tws);
            twsRaw.push({ t: tsStr, v: r1(tws) });
          }
          if (det.wind && tsStr) emit(det.wind.feed(tws, getLogTs()));
        }
        // "Moving" gate: prefer STW, but fall back to SOG when the paddlewheel
        // reads persistently 0 despite genuine motion (seen on some VDR logs) —
        // without this, wind-angle series end up empty even though the boat
        // was clearly sailing, silently breaking anything downstream that
        // depends on AWA/TWA (tack detection, wind charts).
        const isMoving = stw >= 0.5 || (lastSog !== null && lastSog >= 0.5);
        if (tws > 0 && isMoving) {
          const twa = Math.asin(Math.min(1, lastAwsKn * Math.sin(awaRad) / tws)) * 180 / Math.PI;
          if (!isNaN(twa)) {
            const signedTwa = lastAwaDeg < 0 ? -Math.abs(twa) : Math.abs(twa);
            twaV.push(Math.abs(twa));
            if (tsStr) twaRaw.push({ t: tsStr, v: Math.round(signedTwa) });
          }
        }
        if (isMoving && tsStr && lastAwaDeg !== null) {
          awaRaw.push({ t: tsStr, v: Math.round(lastAwaDeg) });
        }
      }
    }

    // ── MWD ──
    if (st === 'MWD' && f.length >= 6) {
      const dir = parseFloat(f[1]); // degrees true
      if (!isNaN(dir) && dir >= 0 && dir <= 360) {
        twdV.push(dir);
        if (rows) noteValue('twd', Math.round(dir), getLogTs());
        const bucket = tsStr ? intervalBuckets[getLogTs().getUTCHours()] : null;
        if (bucket) bucket.twdValues.push(dir);
      }
      const kn = parseFloat(f[5]);
      if (!isNaN(kn) && kn >= 0 && kn < 200) {
        twsV.push(kn);
        // Chart, weather table and wind events: only if MWV/VHW don't already supply them
        if (rows && !hasTrueWind) noteValue('tws', r1(kn), getLogTs());
        if (!hasTrueWind && tsStr) {
          const bucket = intervalBuckets[getLogTs().getUTCHours()];
          if (bucket) bucket.twsValues.push(kn);
          twsRaw.push({ t: tsStr, v: r1(kn) });
          if (det.wind) emit(det.wind.feed(kn, getLogTs()));
        }
      }
    }

    // ── MTA ──
    if (st === 'MTA' && f.length >= 3) {
      const temp = parseFloat(f[1]);
      const u = strip(f[2] || '');
      if (!isNaN(temp) && tsStr) {
        const tempC = (u === 'F') ? (temp - 32) * 5 / 9 : temp;
        const bucket = getLogTs().getUTCHours();
        if (intervalBuckets[bucket]) intervalBuckets[bucket].tempValues.push(tempC);
      }
    }

    // ── MDA ──
    if (st === 'MDA' && f.length >= 6) {
      const temp = parseFloat(f[5]);
      if (!isNaN(temp) && tsStr) {
        const bucket = getLogTs().getUTCHours();
        if (intervalBuckets[bucket]) intervalBuckets[bucket].tempValues.push(temp);
      }
    }

    // ── RPM ──
    if (st === 'RPM' && f.length >= 4) {
      const rpm = parseFloat(f[3]), status = strip(f[5] || '');
      if (!isNaN(rpm) && (status === 'A' || status === '')) {
        const absRpm = Math.abs(rpm);
        rpmE.push({ time: getLogTs(), rpm: absRpm });
        if (det.engine && tsStr) emit(det.engine.feed(absRpm, getLogTs()));
      }
    }

    // ── XDR: voltage, current, SOC, fuel, engine temp, runtime ──
    if (st === 'XDR' && f.length >= 5) {
      for (let xi = 1; xi + 3 < f.length; xi += 4) {
        const xVal = parseFloat(f[xi + 1]);
        const xUnit = f[xi + 2];
        const xId = strip(f[xi + 3] || '').toUpperCase();
        if (isNaN(xVal)) continue;
        // ENGINE#0 — coolant temperature in °C (transducer type C)
        if (xUnit === 'C' && xId.startsWith('ENGINE')) {
          if (xVal > -50 && xVal < 200) engineTempV.push({ time: getLogTs(), v: xVal });
        }
        // FUEL#0 — fuel tank level as %, comes from V transducer with % unit
        if (xUnit === '%' && xId.startsWith('FUEL')) {
          if (xVal >= 0 && xVal <= 100) fuelLevelV.push({ time: getLogTs(), v: xVal });
        }
        // RUNTIME#0 — engine runtime hour meter reading
        if (xUnit === 'h' && xId.startsWith('RUNTIME')) {
          if (xVal >= 0 && xVal < 100000) runtimeV.push({ time: getLogTs(), v: xVal });
        }
        if (det.battery && xUnit === 'V' && xVal > 0 && xVal < 50 && xId !== 'FUEL') {
          emit(det.battery.feed(xVal, getLogTs(), xId));
        }
        if (xUnit === 'A' && (xId === 'BATT' || xId === 'CHG')) {
          const amps = xId === 'CHG' ? Math.abs(xVal) : -Math.abs(xVal);
          currentV.push(amps);
          if (lastCurrentTime && tsStr) {
            const dtH = (getLogTs() - lastCurrentTime) / 3600000;
            if (dtH > 0 && dtH < 1) ahConsumed += Math.abs(amps) * dtH;
          }
          lastCurrentTime = getLogTs();
        }
        if (xUnit === '%' && xId === 'SOC') {
          socV.push(xVal);
        }
      }
    }

    // ── VDM: AIS vessel positions ──
    if (collectAIS && st === 'VDM' && f.length >= 7) {
      const fragCount = parseInt(f[1], 10);
      const fragNum = parseInt(f[2], 10);
      if (fragCount === 1 && fragNum === 1) {
        const pos = parseAISPosition(f[5]);
        if (pos) {
          if (!aisVessels[pos.mmsi]) aisVessels[pos.mmsi] = [];
          aisVessels[pos.mmsi].push({
            lat: pos.lat, lon: pos.lon, time: tsStr || null,
            sog: pos.sog, cog: pos.cog
          });
        }
      }
    }

    // ── VDO: own-vessel AIS position (Class B) ──
    // Used as fallback track source when RMC is absent but logTs is available.
    // Class B transmits every 30s, giving coarser track resolution than RMC.
    // Only used if:
    //   (a) line has an ISO timestamp (logTs) — requires includeTimestamp: true
    //   (b) no RMC fix received within the last vdoFallbackSec seconds
    if ((st === 'VDM' ? false : st === 'VDO') && f.length >= 6 && tsStr) {
      const VDO_FALLBACK_SEC = (config.vdoFallbackSec !== undefined ? config.vdoFallbackSec : 60) * 1000;
      const lastRmcMs = lastPos && lastPos.time ? new Date(lastPos.time).getTime() : 0;
      const gapMs = getLogTs().getTime() - lastRmcMs;
      if (gapMs > VDO_FALLBACK_SEC) {
        const fragCount = parseInt(f[1], 10);
        const fragNum = parseInt(f[2], 10);
        if (fragCount === 1 && fragNum === 1) {
          const pos = parseAISPosition(f[5]);
          // Only use if valid lat/lon and message type 18 (Class B position)
          if (pos && Math.abs(pos.lat) < 90 && Math.abs(pos.lon) < 180 && pos.lat !== 0 && pos.lon !== 0) {
            const sog = pos.sog !== null ? pos.sog : null;
            const pt = {
              lat: pos.lat, lon: pos.lon,
              sog, time: tsStr,
              src: 'vdo'  // mark as VDO-derived for diagnostics
            };
            track.push(pt);
            lastPos = pt;
            if (sog !== null && !isNaN(sog)) sogV.push(sog);
            if (prevPos) addTravel(prevPos, pos, sog);
            prevPos = pos;
            if (rows) addRow(pt, getLogTs());
            if (!startTime || getLogTs() < startTime) startTime = getLogTs();
            if (!endTime || getLogTs() > endTime) endTime = getLogTs();
          }
        }
      }
    }

    // ── SKAIS: AIS via SignalK (NMEA2000 boats) ──
    if (collectAIS && f[0] === '$SKAIS' && f.length >= 6) {
      const mmsi = f[1];
      const pos = parseLatLon(f[2], f[3], f[4], f[5]);
      if (pos && mmsi) {
        const sog = f.length >= 7 ? parseFloat(f[6]) : null;
        const cog = f.length >= 8 ? parseFloat(strip(f[7] || '')) : null;
        if (!aisVessels[mmsi]) aisVessels[mmsi] = [];
        aisVessels[mmsi].push({
          lat: pos.lat, lon: pos.lon, time: tsStr || null,
          sog: !isNaN(sog) ? sog : null, cog: !isNaN(cog) ? cog : null
        });
      }
    }

    // ── DBT: Depth Below Transducer ──
    if (st === 'DBT' && f.length >= 5) {
      const dm = parseFloat(f[3]);
      if (!isNaN(dm) && dm > 0 && dm < 9999) {
        depthV.push(dm);
        if (tsStr) depthRaw.push({ t: tsStr, v: r1(dm) });
        if (!shallowest || dm < shallowest.depth) {
          shallowest = { depth: dm, lat: lastPos ? lastPos.lat : null, lon: lastPos ? lastPos.lon : null, time: lastPos ? lastPos.time : (tsStr || null) };
        }
      }
    }

    // ── DBS: Depth Below Surface ──
    if (st === 'DBS' && f.length >= 5) {
      const dm = parseFloat(f[3]);
      if (!isNaN(dm) && dm > 0 && dm < 9999) {
        depthV.push(dm);
        if (tsStr) depthRaw.push({ t: tsStr, v: r1(dm) });
        if (!shallowest || dm < shallowest.depth) {
          shallowest = { depth: dm, lat: lastPos ? lastPos.lat : null, lon: lastPos ? lastPos.lon : null, time: lastPos ? lastPos.time : (tsStr || null) };
        }
      }
    }

    // ── DPT: Depth ──
    if (st === 'DPT' && f.length >= 2) {
      const dm = parseFloat(f[1]);
      const offset = f.length >= 3 ? parseFloat(f[2]) : 0;
      const depth = !isNaN(dm) && dm > 0 ? dm + (isNaN(offset) ? 0 : offset) : NaN;
      if (!isNaN(depth) && depth > 0 && depth < 9999) {
        depthV.push(depth);
        if (tsStr) depthRaw.push({ t: tsStr, v: r1(depth) });
        if (!shallowest || depth < shallowest.depth) {
          shallowest = { depth, lat: lastPos ? lastPos.lat : null, lon: lastPos ? lastPos.lon : null, time: lastPos ? lastPos.time : (tsStr || null) };
        }
      }
    }

    if (rows) {
      // One hook for all depth sentences (DBT, DBS/DBK, DPT)
      if (depthV.length > depthSeen) {
        depthSeen = depthV.length;
        noteValue('depth', r1(depthV[depthV.length - 1]), getLogTs());
      }
      // VLW field 3: trip distance through the water (nm)
      if (st === 'VLW' && f.length >= 4) {
        const trip = parseFloat(f[3]);
        if (!isNaN(trip)) noteValue('log', trip, getLogTs());
      }
    }

    // (HDG / HDM / HDT are handled inline above, before split())

    // ── RSA: Rudder Sensor Angle ──
    if (st === 'RSA' && f.length >= 3) {
      const angle = parseFloat(f[1]);
      const status = strip(f[2] || '');
      if (!isNaN(angle) && (status === 'A' || status === '')) rsaV.push(angle);
    }

    // ── XTE: Cross-Track Error ──
    if (st === 'XTE' && f.length >= 6) {
      const status = f[1];
      const xte = parseFloat(f[3]);
      const dir = f[4];
      if (status === 'A' && !isNaN(xte)) xteV.push(dir === 'L' ? -xte : xte);
    }

    // ── APB: Autopilot Sentence B ──
    if (st === 'APB' && f.length >= 14) {
      const status = f[1];
      if (status === 'A' && !apActive) {
        apActive = true;
        apCurrentStart = tsStr || null;
        apCurrentMode = 'track';
      } else if (status !== 'A' && apActive) {
        apActive = false;
        if (apCurrentStart) apSegments.push({ start: apCurrentStart, end: tsStr || null, mode: apCurrentMode || 'track' });
        apCurrentStart = null;
      }
    }

    // ── DSC: Digital Selective Calling ──
    if (st === 'DSC' && f.length >= 4) {
      const mmsi = f[2] || '';
      const catCode = f[3] || '';
      const cat = DSC_CAT[catCode] || 'other';
      const nature = (f.length >= 5 && DSC_NATURE[f[4]]) ? DSC_NATURE[f[4]] : null;
      let dscPos = null;
      for (let pi = 4; pi + 3 < f.length; pi++) {
        if ((f[pi+1] === 'N' || f[pi+1] === 'S') && (f[pi+3] === 'E' || f[pi+3] === 'W')) {
          dscPos = parseLatLon(f[pi], f[pi+1], f[pi+2], f[pi+3]);
          if (dscPos) break;
        }
      }
      const dsc = { mmsi, category: cat, nature, lat: dscPos ? dscPos.lat : null, lon: dscPos ? dscPos.lon : null, time: tsStr || null };
      dscCalls.push(dsc);
      if (cat !== 'routine') {
        const detail = nature ? t('dscCallNature', cat.toUpperCase(), mmsi, nature) : t('dscCall', cat.toUpperCase(), mmsi);
        events.push({ type: 'dsc', time: dsc.time, detail, lat: dsc.lat, lon: dsc.lon });
      }
    }
  }

  // ── Finalize ───────────────────────────────────────────────────

  if (det.engine) {
    det.engine.finalize(endTime);
    // A few spiky RPM samples (bus noise, a flaky sensor) are not engine use: drop runs
    // shorter than ENGINE_MIN_RUN_SEC together with their start/stop events.
    const minMs = ENGINE_MIN_RUN_SEC * 1000;
    const noise = det.engine.periods.filter(pd => (new Date(pd.end) - new Date(pd.start)) < minMs);
    if (noise.length) {
      const drop = new Set();
      noise.forEach(pd => { drop.add(pd.start); drop.add(pd.end); });
      det.engine.periods = det.engine.periods.filter(pd => noise.indexOf(pd) < 0);
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i].type === 'engine' && drop.has(events[i].time)) events.splice(i, 1);
      }
    }
  }
  const enginePeriods = det.engine ? det.engine.periods : [];
  let engineHours = det.engine ? det.engine.totalHours() : 0;

  // If runtime hour-meter (XDR RUNTIME) gave non-zero delta, it's more accurate
  // than RPM-derived estimates. Use it as authoritative for the day's engine hours.
  if (runtimeV.length > 1) {
    const delta = runtimeV[runtimeV.length - 1].v - runtimeV[0].v;
    if (delta > 0 && delta < 24) {
      engineHours = delta;
    }
  }

  // Fallback engine hours from RPM data (only if no periods detected and no runtime delta)
  if (enginePeriods.length === 0) {
    const rpmThr = config.evEngineRpmThreshold || 100;
    for (let i = 1; i < rpmE.length; i++) {
      if (rpmE[i].time && rpmE[i - 1].time && rpmE[i - 1].rpm > rpmThr) {
        const dt = (rpmE[i].time - rpmE[i - 1].time) / 3600000;
        if (dt > 0 && dt < 1) engineHours += dt;
      }
    }
  }

  // ── Fuel segments: motor vs sail distance ────────────────────
  let fuelSegments = null;
  if (totalDist > 0 && enginePeriods.length > 0) {
    // Calculate distance covered during engine-on periods
    let motorDist = 0;
    for (const period of enginePeriods) {
      if (!period.start || !period.end) continue;
      const pStart = new Date(period.start).getTime();
      const pEnd = new Date(period.end).getTime();
      // Walk the track and sum distances within engine-on windows
      for (let i = 1; i < track.length; i++) {
        if (!track[i].time || !track[i - 1].time) continue;
        const tTime = new Date(track[i].time).getTime();
        const tPrev = new Date(track[i - 1].time).getTime();
        if (tTime >= pStart && tPrev >= pStart && tTime <= pEnd) {
          const d = haversineNm(track[i - 1].lat, track[i - 1].lon, track[i].lat, track[i].lon);
          if (d < 10) motorDist += d;
        }
      }
    }
    const sailDist = Math.max(0, totalDist - motorDist);
    const motorPct = Math.round(motorDist / totalDist * 100);
    fuelSegments = {
      motorDistNm: r2(motorDist),
      sailDistNm: r2(sailDist),
      motorPct,
      motorHours: r2(engineHours)
    };
  }

  // ── Post-processing: automatic event detection on collected data ──

  /**
   * Stationary detection: find stretches where the boat stayed within a small radius
   * at very low speed, then say what kind they were. Emits start/end events of type
   * 'anchor' with anchorKind:
   *   'moored'      heading hardly moves (lines hold the boat still)
   *   'anchor'      heading swings with wind and current
   *   'stationary'  no heading data to tell the two apart
   *
   * Heuristic: SOG < 0.5kn for >= 30 minutes, drift radius < 50m. A short burst of
   * speed (< 2 min) does not end the stretch: one night at anchor stays one stretch.
   * Kind: median over 10-minute windows of the heading range. Measured: ~2 degrees
   * moored in a strong wind, 38-79 degrees at anchor in 3-9 kn.
   */
  function circularRange(vals) {
    const v = vals.slice().sort((x, y) => x - y);
    let maxGap = 0;
    for (let i = 0; i < v.length; i++) {
      const gap = i === v.length - 1 ? v[0] + 360 - v[i] : v[i + 1] - v[i];
      if (gap > maxGap) maxGap = gap;
    }
    return 360 - maxGap;
  }
  function classifyStill(fromMs, toMs) {
    const WIN = 600000, MIN_SAMPLES = 30, SWING_DEG = 10;
    const nWin = Math.floor((toMs - fromMs + 1) / WIN);
    if (nWin < 1) return 'stationary';
    const buckets = [];
    for (let w = 0; w < nWin; w++) buckets.push([]);
    for (let i = 0; i < hdgTimed.length; i += 2) {      // one pass over the heading samples
      const w = Math.floor((hdgTimed[i] - fromMs) / WIN);
      if (w >= 0 && w < nWin) buckets[w].push(hdgTimed[i + 1]);
    }
    const ranges = buckets.filter(b => b.length >= MIN_SAMPLES).map(circularRange);
    if (!ranges.length) return 'stationary';
    ranges.sort((x, y) => x - y);
    const median = ranges[Math.floor(ranges.length / 2)];
    return median < SWING_DEG ? 'moored' : 'anchor';
  }
  function detectAnchorEvents() {
    const MIN_DURATION_MS = 30 * 60 * 1000;
    const MAX_SOG = 0.5;                       // kn
    const MAX_DRIFT_NM = 50 / 1852;            // 50m
    const GRACE_MS = 2 * 60 * 1000;            // a burst of speed shorter than this does not end the stretch
    if (track.length < 10) return;
    const KEYS = {
      anchor:     ['anchorDropped', 'anchorWeighed'],
      moored:     ['mooredStart', 'mooredEnd'],
      stationary: ['stationaryStart', 'stationaryEnd']
    };
    function emitStretch(start, endPt, center, atEnd) {
      const from = new Date(start.time).getTime(), to = new Date(endPt.time).getTime();
      if (to - from < MIN_DURATION_MS) return;
      const hours = Math.round((to - from) / 3600000 * 10) / 10;
      const kind = classifyStill(from, to);
      const keys = KEYS[kind];
      events.push({ type: 'anchor', anchorKind: kind, time: start.time, detail: t(keys[0], hours), lat: center.lat, lon: center.lon });
      if (!atEnd) events.push({ type: 'anchor', anchorKind: kind, time: endPt.time, detail: t(keys[1]), lat: endPt.lat, lon: endPt.lon });
    }
    let segStart = null, segCenter = null, segDriftMax = 0, lastLow = null, fastSince = null;
    for (let i = 0; i < track.length; i++) {
      const pt = track[i];
      if (!pt.time) continue;
      const sog = pt.sog;
      const lowSog = (sog === null || sog === undefined || sog < MAX_SOG);
      if (lowSog && segStart === null) {
        segStart = pt; segCenter = { lat: pt.lat, lon: pt.lon }; segDriftMax = 0; lastLow = pt; fastSince = null;
      } else if (lowSog && segStart) {
        fastSince = null; lastLow = pt;
        const drift = haversineNm(segCenter.lat, segCenter.lon, pt.lat, pt.lon);
        if (drift > segDriftMax) segDriftMax = drift;
        if (segDriftMax > MAX_DRIFT_NM) {         // it moved: not a stationary stretch
          segStart = null; segCenter = null; segDriftMax = 0; lastLow = null;
        }
      } else if (!lowSog && segStart) {
        if (fastSince === null) fastSince = pt;
        if (new Date(pt.time).getTime() - new Date(fastSince.time).getTime() >= GRACE_MS) {
          emitStretch(segStart, lastLow || fastSince, segCenter, false);
          segStart = null; segCenter = null; segDriftMax = 0; lastLow = null; fastSince = null;
        }
      }
    }
    // Still stationary at the end of the log (or a burst of speed right at the end)
    if (segStart && track.length > 0) {
      emitStretch(segStart, track[track.length - 1], segCenter, true);
    }
  }

  /**
   * Harbor arrival/departure detection: match start and end positions of the day
   * to a known harbor database. If start position is within 200m of a harbor,
   * emit 'departure' event. If end position is within 200m of a harbor and
   * boat stopped there for >5 min, emit 'arrival' event.
   *
   * The harbor list is provided via opts.harbors as [{name, lat, lon}, ...].
   */
  function detectHarborEvents() {
    const HARBOR_RADIUS_NM = 200 / 1852; // 200m
    const STOP_MIN_DURATION_MS = 5 * 60 * 1000;
    const harbors = opts.harbors || [];
    if (!harbors.length || track.length < 2) return;

    function nearestHarbor(lat, lon) {
      let best = null, bestDist = Infinity;
      for (const h of harbors) {
        const d = haversineNm(lat, lon, h.lat, h.lon);
        if (d < bestDist) { bestDist = d; best = h; }
      }
      return (best && bestDist <= HARBOR_RADIUS_NM) ? { harbor: best, distance: bestDist } : null;
    }

    // Departure: first position with movement after a stationary start
    const first = track[0];
    const depHarbor = nearestHarbor(first.lat, first.lon);
    if (depHarbor && first.time) {
      events.push({
        type: 'harbor',
        time: first.time,
        detail: t('harborDeparture', depHarbor.harbor.spot ? depHarbor.harbor.name + ' – ' + depHarbor.harbor.spot : depHarbor.harbor.name),
        lat: first.lat,
        lon: first.lon
      });
    }

    // Arrival: last position if near harbor, AND last few minutes show stopped state
    const last = track[track.length - 1];
    const arrHarbor = nearestHarbor(last.lat, last.lon);
    if (arrHarbor && last.time) {
      // Verify stopped for last 5+ minutes
      let arrTime = last.time;
      for (let i = track.length - 1; i >= 0; i--) {
        const pt = track[i];
        if (!pt.time) continue;
        const distFromLast = haversineNm(pt.lat, pt.lon, last.lat, last.lon);
        if (distFromLast < HARBOR_RADIUS_NM) arrTime = pt.time;
        else break;
      }
      const stopMs = new Date(last.time).getTime() - new Date(arrTime).getTime();
      if (stopMs >= STOP_MIN_DURATION_MS) {
        events.push({
          type: 'harbor',
          time: arrTime,
          detail: t('harborArrival', arrHarbor.harbor.spot ? arrHarbor.harbor.name + ' – ' + arrHarbor.harbor.spot : arrHarbor.harbor.name),
          lat: last.lat,
          lon: last.lon
        });
      }
    }
  }

  /**
   * Suspect sail reduction: detect SOG drops that don't correlate with wind change.
   * If SOG drops by >30% over a short window while TWS stays roughly constant,
   * the most likely cause is a sail change (reefing, dropping headsail).
   *
   * This is heuristic — not always correct — but flags moments worth reviewing.
   */
  function detectSailReductions() {
    const WINDOW_PTS = 6;        // ~3 min at 30s sampling
    const SOG_DROP_RATIO = 0.7;  // new SOG < 70% of old
    const TWS_STABLE_PCT = 0.20; // wind change within 20%
    const MIN_SOG = 2;           // skip if both speeds very low
    if (track.length < WINDOW_PTS * 3 || twsV.length < 10) return;

    // Build TWS-by-time lookup using interval buckets approximate
    // For a simple implementation: get global TWS samples, walk track points and
    // match by index ratio (good enough since both arrays are time-ordered).
    const twsRatio = twsV.length / track.length;

    let lastDetectionIdx = -WINDOW_PTS * 5;
    for (let i = WINDOW_PTS * 2; i < track.length - WINDOW_PTS; i++) {
      if (i - lastDetectionIdx < WINDOW_PTS * 3) continue; // throttle: max one per ~9 min
      const pt = track[i];
      if (!pt.time) continue;

      // Average SOG before and after this point
      let sogBefore = 0, cntBefore = 0;
      for (let j = i - WINDOW_PTS * 2; j < i; j++) {
        if (track[j].sog !== null && track[j].sog !== undefined) { sogBefore += track[j].sog; cntBefore++; }
      }
      let sogAfter = 0, cntAfter = 0;
      for (let j = i; j < i + WINDOW_PTS; j++) {
        if (track[j].sog !== null && track[j].sog !== undefined) { sogAfter += track[j].sog; cntAfter++; }
      }
      if (cntBefore < WINDOW_PTS / 2 || cntAfter < WINDOW_PTS / 2) continue;
      sogBefore /= cntBefore; sogAfter /= cntAfter;

      if (sogBefore < MIN_SOG || sogAfter < MIN_SOG) continue;
      if (sogAfter / sogBefore > SOG_DROP_RATIO) continue;

      // Wind stability check
      const twsIdxBefore = Math.floor((i - WINDOW_PTS) * twsRatio);
      const twsIdxAfter = Math.floor((i + WINDOW_PTS / 2) * twsRatio);
      if (twsIdxBefore < 0 || twsIdxAfter >= twsV.length) continue;
      const twsBefore = twsV[twsIdxBefore];
      const twsAfter = twsV[twsIdxAfter];
      if (twsBefore < 5) continue; // ignore light wind
      if (Math.abs(twsAfter - twsBefore) / twsBefore > TWS_STABLE_PCT) continue;

      // SOG dropped significantly while wind stable — likely sail change
      events.push({
        type: 'sailchange',
        time: pt.time,
        detail: t('sailReductionSuspect',
          Math.round(twsBefore),
          sogBefore.toFixed(1),
          sogAfter.toFixed(1)),
        lat: pt.lat,
        lon: pt.lon
      });
      lastDetectionIdx = i;
    }
  }

  /**
   * How the log ends: the trailing stretch where the boat sat still (SOG < 0.5 kn, within 50 m of
   * the last position), from 5 minutes up. Short of the 30 minutes an anchor/moored event needs, but
   * enough to tell "arrived in a harbour" once the plugin knows the place (see addEndStopEvent).
   */
  function endStillStretch() {
    const MIN_MS = 5 * 60 * 1000, MAX_NM = 50 / 1852;
    const last = track[track.length - 1];
    if (!last || !last.time || track.length < 2) return null;
    let first = null;
    for (let i = track.length - 1; i >= 0; i--) {
      const pt = track[i];
      if (!pt.time) continue;
      const low = (pt.sog === null || pt.sog === undefined || pt.sog < 0.5);
      if (!low || haversineNm(pt.lat, pt.lon, last.lat, last.lon) > MAX_NM) break;
      first = pt;
    }
    if (!first) return null;
    const ms = new Date(last.time).getTime() - new Date(first.time).getTime();
    if (ms < MIN_MS) return null;
    return { time: first.time, lat: last.lat, lon: last.lon, hours: Math.round(ms / 3600000 * 100) / 100 };
  }
  const endStill = endStillStretch();

  // Run the detectors (each is a no-op if config disables it or data insufficient)
  if (config.evAnchorEnabled !== false) detectAnchorEvents();
  if (config.evHarborEnabled !== false) detectHarborEvents();
  if (config.evSailChangeEnabled !== false) detectSailReductions();

  // Downsample track for display using hybrid distance+time sampling.
  // A point is accepted if:
  //   (a) it is further than the distance threshold from the last accepted point
  //       (preserves course changes and sailing track), OR
  //   (b) more than 5 minutes have elapsed since the last accepted point
  //       (guarantees temporal resolution at anchor/in marina for stability analysis)
  // This ensures stationary periods show drift rather than collapsing to a single point.
  const TIME_GUARANTEE_MS = 5 * 60 * 1000; // 5 minutes
  let displayTrack = track;
  if (!opts.fullTrack && track.length > TRACK_MAX_POINTS) {
    let totDist = 0;
    for (let i = 1; i < track.length; i++) {
      totDist += haversineNm(track[i-1].lat, track[i-1].lon, track[i].lat, track[i].lon);
    }
    const threshold = totDist / TRACK_MAX_POINTS;
    displayTrack = [track[0]];
    let lastAccepted = track[0];
    for (let i = 1; i < track.length - 1; i++) {
      const pt = track[i];
      const d = haversineNm(lastAccepted.lat, lastAccepted.lon, pt.lat, pt.lon);
      const dt = (pt.time && lastAccepted.time)
        ? new Date(pt.time).getTime() - new Date(lastAccepted.time).getTime()
        : Infinity;
      if (d >= threshold || dt >= TIME_GUARANTEE_MS) {
        displayTrack.push(pt);
        lastAccepted = pt;
      }
    }
    // Always include last point
    if (track.length > 1) displayTrack.push(track[track.length - 1]);
  }

  // Aggregate stats
  // Average speed counts only "moving" samples (above threshold) — excludes
  // periods at anchor or in harbor where SOG is near zero, which would otherwise
  // skew the average downward and misrepresent the actual sailing performance.
  const sogMovingThreshold = (config.movingSogThresholdKn !== undefined ? config.movingSogThresholdKn : 0.5);
  const sogMoving = sogV.filter(v => v >= sogMovingThreshold);
  const sogAvg = sogMoving.length ? sogMoving.reduce((a, b) => a + b, 0) / sogMoving.length : null;
  const sogMax = sogV.length ? arrMax(sogV) : null;
  const twsMax = twsV.length ? arrMax(twsV) : null;
  const twsAvg = twsV.length ? twsV.reduce((a, b) => a + b, 0) / twsV.length : null;
  const twaAvg = twaV.length ? twaV.reduce((a, b) => a + b, 0) / twaV.length : null;
  const twaMin = twaV.length ? arrMin(twaV) : null;
  const twaMax = twaV.length ? arrMax(twaV) : null;

  // ── Time breakdown: underway / at anchor / moored ─────────────────────────
  // Walks the track and buckets the interval between consecutive fixes:
  //   underway  SOG >= threshold
  //   anchor    SOG < threshold and an anchor event window is open
  //   moored    the rest (harbour, start/end of day)
  // The three always sum to durationHours.
  let transitSec = 0, anchorSec = 0, mooredSec = 0;
  if (track.length >= 2 && startTime && endTime) {
    const anchorWindows = [];
    let anchorStart = null;
    let anchorKindOpen = null;
    for (const ev of events) {
      if (ev.type !== 'anchor' || !ev.time) continue;
      if (!anchorStart) { anchorStart = new Date(ev.time).getTime(); anchorKindOpen = ev.anchorKind || 'anchor'; }
      else {
        // moored and merely stationary stretches are not time at anchor
        if (anchorKindOpen === 'anchor') anchorWindows.push({ from: anchorStart, to: new Date(ev.time).getTime() });
        anchorStart = null;
      }
    }
    if (anchorStart && anchorKindOpen === 'anchor') anchorWindows.push({ from: anchorStart, to: endTime.getTime() });

    for (let i = 1; i < track.length; i++) {
      const pt = track[i], prev = track[i - 1];
      if (!pt.time || !prev.time) continue;
      const dtSec = (new Date(pt.time).getTime() - new Date(prev.time).getTime()) / 1000;
      if (dtSec <= 0 || dtSec > 3600) continue; // ignore gaps over an hour
      const sog = pt.sog !== null && pt.sog !== undefined ? pt.sog : 0;
      if (sog >= sogMovingThreshold) { transitSec += dtSec; continue; }
      const ms = new Date(pt.time).getTime();
      let atAnchor = false;
      for (const w of anchorWindows) { if (ms >= w.from && ms <= w.to) { atAnchor = true; break; } }
      if (atAnchor) anchorSec += dtSec; else mooredSec += dtSec;
    }
  }

  const depthMin = depthV.length ? arrMin(depthV) : null;
  const depthMax = depthV.length ? arrMax(depthV) : null;
  const depthAvg = depthV.length ? depthV.reduce((a, b) => a + b, 0) / depthV.length : null;

  // ── Tack / gybe detection ────────────────────────────────────────────────
  // A tack is identified from a stable leg (SOG > 1.5kn, |AWA| < 90°, i.e.
  // upwind) that ends when AWA changes sign through 0° (head-to-wind) to a
  // stable leg on the other side. A gybe is the downwind mirror: a stable
  // leg with |AWA| > 90° that ends when AWA changes sign through 180°
  // (dead-downwind) to a stable leg on the other side. Both share the same
  // detection shape, so one function handles both via a coordinate
  // transform that maps each maneuver's crossing point to 0:
  //   tack:  coord(awa) = awa              — crosses 0 at head-to-wind
  //   gybe:  coord(awa) = awa>0?awa-180:awa+180 — crosses 0 at dead-downwind
  //
  // Each detected event reports the COG before/after (their difference is
  // the overstaghoek / gijphoek) and the AWA on each side. Originally
  // developed interactively for the 18-08 log analysis, now run
  // automatically for every log.
  //
  // Single-event merging: a real tack or gybe can make the boat's heading
  // overshoot and correct right after the turn (autopilot settling, a wave
  // pushing the bow through again), which without a cooldown could register
  // as a second, spurious event moments after the first. mergeMs enforces a
  // minimum gap between two recorded events of the SAME kind: a candidate
  // whose crossing falls within mergeMs of the previously recorded one is
  // treated as part of the same maneuver and dropped, not counted again.
  //
  // The two callers below use very different mergeMs values deliberately:
  // tacks can legitimately happen every few seconds (pre-start dial-ups),
  // so their cooldown is minimal and spacing instead comes from the
  // skip-ahead after a recorded event; gybes get a few minutes' cooldown
  // since a boom rarely crosses twice that fast — though this only guards
  // against re-detecting one maneuver, not a boat wandering across 180°
  // over several minutes while dead downwind (see the gybe call site).
  function detectCourseChanges(awaPts, sogPts, track, opts) {
    const events = [];
    if (awaPts.length <= 10 || sogPts.length <= 10) return events;

    const coord = opts.coord;           // maps raw AWA -> crossing coordinate
    const gateMax = opts.gateMax;       // |coord| must be under this to start a leg
    const mergeMs = opts.mergeMs !== undefined ? opts.mergeMs : 180000;

    const sogAt = (tMs) => {
      let best = null, bestDt = Infinity;
      for (const p of sogPts) {
        const dt = Math.abs(new Date(p.t).getTime() - tMs);
        if (dt < bestDt) { bestDt = dt; best = p.v; }
      }
      return bestDt < 120000 ? best : null; // within 2 min
    };
    const cogAt = (tMs) => {
      let best = null, bestDt = Infinity;
      for (const p of track) {
        if (p.cog == null || !p.time) continue;
        const dt = Math.abs(new Date(p.time).getTime() - tMs);
        if (dt < bestDt) { bestDt = dt; best = p.cog; }
      }
      return bestDt < 120000 ? best : null;
    };

    const WIN = 5; // points either side, ~smoothing window
    let lastEventMs = -Infinity;
    let i = WIN;
    while (i < awaPts.length - WIN) {
      const tMs = new Date(awaPts[i].t).getTime();
      const sog = sogAt(tMs);
      const c0 = coord(awaPts[i].v);
      if (sog === null || sog < 1.5 || Math.abs(c0) > gateMax) { i++; continue; }

      const startIdx = i;
      const startSign = c0 >= 0 ? 1 : -1;
      let j = i;
      while (j < awaPts.length - 1) {
        const cNext = coord(awaPts[j + 1].v);
        const s = sogAt(new Date(awaPts[j + 1].t).getTime());
        if (s === null || s < 1.0 || Math.abs(cNext) > gateMax + 10) break;
        if ((cNext >= 0 ? 1 : -1) !== startSign && Math.abs(cNext) < gateMax) break; // sign flip
        j++;
      }

      let eventRecorded = false;
      if (j < awaPts.length - 1) {
        const afterIdx = j + 1;
        const beforeWin = awaPts.slice(Math.max(startIdx, j - WIN), j + 1);
        const afterWin = awaPts.slice(afterIdx, Math.min(awaPts.length, afterIdx + WIN));
        // 2 points is enough to average — a maneuver right after emerging
        // from another course change may only have a couple of samples on
        // its "before" side before settling onto the new leg.
        if (beforeWin.length >= 2 && afterWin.length >= 2) {
          const cBeforeArr = beforeWin.map(p => coord(p.v));
          const cAfterArr = afterWin.map(p => coord(p.v));
          const avgBefore = cBeforeArr.reduce((a, v) => a + v, 0) / cBeforeArr.length;
          const avgAfter = cAfterArr.reduce((a, v) => a + v, 0) / cAfterArr.length;
          // Stability: every point in each window must share the window's
          // sign (small tolerance at the boundary). Without this, a window
          // that itself swings across the OTHER boundary (e.g. a gybe's
          // AWA swinging 108° → 168° → -157°) can average out to something
          // that coincidentally passes the gate, even though no individual
          // point in the window is near that average — the window isn't
          // stable, it's mid-maneuver.
          const sameSign = (arr, avg) => arr.every(v => (avg >= 0 ? v >= -10 : v <= 10));
          if (avgBefore * avgAfter < 0 && Math.abs(avgBefore) < gateMax && Math.abs(avgAfter) < gateMax &&
              sameSign(cBeforeArr, avgBefore) && sameSign(cAfterArr, avgAfter)) {
            const tBefore = new Date(beforeWin[0].t).getTime();
            const tAfter = new Date(afterWin[afterWin.length - 1].t).getTime();
            if (tAfter - lastEventMs >= mergeMs) { // not a re-detection of the last event
              const cogBefore = cogAt(tBefore);
              const cogAfter = cogAt(tAfter);
              if (cogBefore != null && cogAfter != null) {
                let delta = cogAfter - cogBefore;
                while (delta > 180) delta -= 360;
                while (delta < -180) delta += 360;
                // Tack/gybe classification is already decided by which
                // coordinate crossed zero, above. The COG-delta range here
                // is just a loose sanity check against a spurious pairing —
                // 170° only excludes near-total reversals, since the
                // "before" COG sample can still be biased by an immediately
                // preceding maneuver.
                if (Math.abs(delta) >= 25 && Math.abs(delta) <= 170) {
                  events.push({
                    time: afterWin[0].t,
                    from: opts.sideName(avgBefore, awaPts[startIdx].v),
                    to: opts.sideName(avgAfter, afterWin[0].v),
                    cogBefore: Math.round(cogBefore),
                    cogAfter: Math.round(cogAfter),
                    angleDeg: Math.round(Math.abs(delta)),
                    awaBeforeDeg: Math.round(beforeWin.reduce((a, p) => a + p.v, 0) / beforeWin.length),
                    awaAfterDeg: Math.round(afterWin.reduce((a, p) => a + p.v, 0) / afterWin.length)
                  });
                  eventRecorded = true;
                  lastEventMs = tAfter;
                }
              }
            }
          }
        }
        // Only take the big WIN+1 skip when an event was actually recorded,
        // to avoid re-detecting its own tail. When the sign flip was
        // rejected (too little data, angle out of range, merge-suppressed,
        // etc.) skip just past the flip point instead — a large skip here
        // was jumping clean over the next real event if two happened close
        // together.
        i = eventRecorded ? (j + WIN + 1) : (afterIdx + 1);
      } else {
        i = j + 1;
      }
    }
    return events;
  }

  const tacks = [];
  const gybes = [];
  {
    const awaPts = downsample(awaRaw);
    const sogPts = downsample(sogRaw);
    // Tack: crossing at 0° (head-to-wind), upwind gate |AWA| < 90°.
    // mergeMs is near-zero here — real tacking can happen in rapid
    // succession (pre-start dial-ups, a beat up a narrow channel), so a
    // wall-clock cooldown would wrongly suppress genuine consecutive tacks.
    // Spacing between counted tacks instead comes from the skip-ahead after
    // a recorded event (i = j + WIN + 1 points), which scales with data
    // density rather than assuming a fixed minimum real-world interval.
    tacks.push(...detectCourseChanges(awaPts, sogPts, track, {
      coord: (awa) => awa,
      gateMax: 90,
      mergeMs: 5000,
      sideName: (avg) => (avg >= 0 ? 'SB' : 'BB')
    }));
    // Gybe: crossing at ±180° (dead-downwind), downwind gate |AWA| > 90°,
    // reached by remapping AWA so the 180° boundary becomes the new "zero":
    // awa=180→0, awa=170→-10, awa=-170→10, awa=90→-90, awa=-90→90.
    //
    // mergeMs=3min here is a partial safeguard only — it stops the SAME
    // gybe being registered twice (e.g. an immediate overshoot/correction),
    // but does NOT solve a boat wandering across the 180° boundary in waves
    // over several minutes while dead downwind: each wander can still look
    // like a genuinely settled new leg to this detector and will pass the
    // cooldown every time. That needs hysteresis / minimum-duration /
    // rate-of-turn confirmation — proposed but not implemented yet.
    gybes.push(...detectCourseChanges(awaPts, sogPts, track, {
      coord: (awa) => (awa > 0 ? awa - 180 : awa + 180),
      gateMax: 90,
      mergeMs: 180000,
      sideName: (avg, rawAwa) => (rawAwa >= 0 ? 'SB' : 'BB')
    }));
  }
  const tackAngleAvg = tacks.length
    ? Math.round(tacks.reduce((a, t) => a + t.angleDeg, 0) / tacks.length) : null;
  const gybeAngleAvg = gybes.length
    ? Math.round(gybes.reduce((a, t) => a + t.angleDeg, 0) / gybes.length) : null;

  if (apActive && apCurrentStart) {
    apSegments.push({ start: apCurrentStart, end: endTime ? endTime.toISOString() : null, mode: apCurrentMode || 'track' });
  }
  const hdgAvg = hdgV.length ? r0(hdgV.reduce((a, b) => a + b, 0) / hdgV.length) : null;
  const rsaAvg = rsaV.length ? r1(rsaV.reduce((a, b) => a + b, 0) / rsaV.length) : null;
  const rsaMax = rsaV.length ? r1(arrMax(rsaV.map(Math.abs))) : null;
  const xteAvg = xteV.length ? r2(xteV.reduce((a, b) => a + b, 0) / xteV.length) : null;
  const xteMax = xteV.length ? r2(arrMax(xteV.map(Math.abs))) : null;

  const weatherIntervals = Object.keys(intervalBuckets).sort((a, b) => a - b).map(bucket => {
    const b = intervalBuckets[bucket];
    return {
      hour: parseInt(bucket, 10),
      lat: Math.round((b.latSum / b.count) * 10000) / 10000,
      lon: Math.round((b.lonSum / b.count) * 10000) / 10000,
      measuredTWS: b.twsValues.length ? r1(b.twsValues.reduce((a, v) => a + v, 0) / b.twsValues.length) : null,
      measuredTWD: meanDirection(b.twdValues),
      measuredTemp: b.tempValues.length ? r1(b.tempValues.reduce((a, v) => a + v, 0) / b.tempValues.length) : null
    };
  });

  events.sort((a, b) => (a.time || '').localeCompare(b.time || ''));

  // Stride-based downsampling: pick SERIES_MAX evenly-spaced points
  // so charts show the full trip regardless of total point count.
  function downsample(arr) {
    if (!arr || arr.length <= SERIES_MAX) return arr;
    const step = arr.length / SERIES_MAX;
    const out = [];
    for (let i = 0; i < SERIES_MAX; i++) out.push(arr[Math.floor(i * step)]);
    return out;
  }

  return {
    schemaVersion: STATS_SCHEMA_VERSION,
    rows,
    track: displayTrack, totalDistanceNm: r2(totalDist),
    startTime: startTime ? startTime.toISOString() : null,
    endTime: endTime ? endTime.toISOString() : null,
    durationHours: startTime && endTime ? r2((endTime - startTime) / 3600000) : null,
    transitHours: r2(transitSec / 3600),
    tacks: tacks,
    tackCount: tacks.length,
    tackAngleAvgDeg: tackAngleAvg,
    gybes: gybes,
    gybeCount: gybes.length,
    gybeAngleAvgDeg: gybeAngleAvg,
    endStill,
    anchorHours: r2(anchorSec / 3600),
    mooredHours: r2(mooredSec / 3600),
    sogAvgKn: r2(sogAvg), sogMaxKn: r2(sogMax),
    twsMaxKn: r2(twsMax), twsAvgKn: r2(twsAvg),
    twdAvgDeg: meanDirection(twdV),
    twaAvgDeg: r0(twaAvg), twaMinDeg: r0(twaMin), twaMaxDeg: r0(twaMax),
    twaSamples: twaV.length,
    engineHours: r2(engineHours), enginePeriods,
    rpmSamples: rpmE.length, trackPoints: track.length,
    vdoTrackPoints: track.filter(p => p.src === 'vdo').length,
    // Chart series (timestamped, uniformly downsampled to SERIES_MAX points)
    sogSeries: downsample(sogRaw), twsSeries: downsample(twsRaw), awsSeries: downsample(awsRaw),
    twaSeries: downsample(twaRaw), awaSeries: downsample(awaRaw),
    depthSeries: downsample(depthRaw), stwSeries: downsample(stwRaw),
    // Engine sensor stats from ESP32 / external monitor via XDR sentences
    engineTempMin: engineTempV.length ? r1(arrMin(engineTempV.map(x => x.v))) : null,
    engineTempMax: engineTempV.length ? r1(arrMax(engineTempV.map(x => x.v))) : null,
    engineTempAvg: engineTempV.length ? r1(engineTempV.reduce((a, b) => a + b.v, 0) / engineTempV.length) : null,
    engineTempSamples: engineTempV.length,
    fuelLevelStart: fuelLevelV.length ? r1(fuelLevelV[0].v) : null,
    fuelLevelEnd: fuelLevelV.length ? r1(fuelLevelV[fuelLevelV.length - 1].v) : null,
    fuelLevelMin: fuelLevelV.length ? r1(arrMin(fuelLevelV.map(x => x.v))) : null,
    fuelLevelSamples: fuelLevelV.length,
    runtimeStart: runtimeV.length ? r2(runtimeV[0].v) : null,
    runtimeEnd: runtimeV.length ? r2(runtimeV[runtimeV.length - 1].v) : null,
    runtimeDelta: runtimeV.length > 1 ? r2(runtimeV[runtimeV.length - 1].v - runtimeV[0].v) : null,
    runtimeSamples: runtimeV.length,
    sogSamples: sogV.length, twsSamples: twsV.length,
    depthMinM: r1(depthMin), depthMaxM: r1(depthMax), depthAvgM: r1(depthAvg),
    depthSamples: depthV.length,
    shallowest: shallowest ? { depth: r1(shallowest.depth), lat: shallowest.lat, lon: shallowest.lon, time: shallowest.time } : null,
    hdgSamples: hdgV.length, hdgAvgDeg: hdgAvg,
    rsaSamples: rsaV.length, rsaAvgDeg: rsaAvg, rsaMaxDeg: rsaMax,
    xteSamples: xteV.length, xteAvgNm: xteAvg, xteMaxNm: xteMax,
    apSegments: apSegments.length ? apSegments : undefined,
    dscCalls: dscCalls.length ? dscCalls : undefined,
    ahConsumed: ahConsumed > 0 ? r2(ahConsumed) : null,
    currentSamples: currentV.length,
    socStart: socV.length ? socV[0] : null,
    socEnd: socV.length ? socV[socV.length - 1] : null,
    fuelSegments,
    checksumFails,
    events: events.map(decodeEventText), weatherIntervals,
    aisVessels: collectAIS ? aisVessels : undefined,
    totalLines,
    sentenceTypes: Object.keys(sentenceTypeCounts).sort(),
    sentenceTypeCounts,
    gpsQuality: gpsTotal > 0 ? {
      total: gpsTotal, invalid: gpsInvalid,
      pct: Math.round(gpsInvalid / gpsTotal * 1000) / 10,
      status: (gpsInvalid / gpsTotal) <= 0.02 ? 'green' : (gpsInvalid / gpsTotal) <= 0.10 ? 'orange' : 'red'
    } : null
  };
}

module.exports = { parseLogFile, parseLogFileAsync, parseLatLon, parseDateTime, haversineNm, strip };
