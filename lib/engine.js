'use strict';

/**
 * Engine timeline — one chronological view of every engine run, whether it was
 * detected from the RPM sensor ("auto") or typed in by hand ("manual"), and the
 * hour-meter value at the start and end of each of them.
 *
 * Why: RPM-detected runs used to live only in the per-log statistics, while the
 * total engine hours came from manual events alone. A trip under engine that nobody
 * logged by hand therefore never reached the Engine and Maintenance tabs.
 *
 * Rules
 *  - A reading typed by a person (manual event, or an override on an automatic event)
 *    is the truth for that moment. It is never second-guessed.
 *  - Between two readings the meter is ESTIMATED: previous value + run duration.
 *    Idle time does not count. The estimate is what the UI proposes at every engine-off.
 *  - Runs before the first reading are estimated backwards from it. Without any reading
 *    at all, the estimate starts from the configured base hours.
 *  - A manual run replaces an automatic run it overlaps (same trip, logged twice).
 *  - Runs shorter than MIN_RUN_SEC are sensor noise, not engine use.
 *  - A run that crosses midnight is one run: manual on/off are paired across days, and automatic
 *    runs that were cut in two at a log boundary are joined again (MERGE_GAP_SEC).
 *  - An "on" that never got an "off" is reported in `open`, so the UI can ask for it. Without an
 *    off, nothing is added to the hours for it (unless the RPM sensor saw the same run).
 *
 * Pure functions, no I/O: the plugin gathers the inputs and caches the result.
 */

const MIN_RUN_SEC = 60;
const OVERLAP_TOL_MS = 5 * 60000;   // an automatic run this close to a manual one is the same run
const MERGE_GAP_SEC = 120;          // automatic runs closer together than this were one run cut by a log change
const STALE_OPEN_H = 12;            // an open "on" younger than this may simply be running right now
const LEGACY_DUP_MS = 2 * 60000;    // legacy engine-hours.json reading next to an event = the same reading

const r2 = v => Math.round(v * 100) / 100;
const ms = t => new Date(t).getTime();

/** Drop sensor noise (spikes in the RPM stream) and anything without a usable span. */
function filterAutoPeriods(periods) {
  return (periods || []).filter(p => {
    if (!p || !p.start || !p.end || p.manual) return false;
    const d = ms(p.end) - ms(p.start);
    return d >= MIN_RUN_SEC * 1000;
  });
}

/**
 * Join automatic runs that touch: the log ends at midnight (or at a size limit, or at a restart)
 * and the next log starts with the engine already running, so one run shows up as two.
 */
function mergeAutoPeriods(periods) {
  const list = (periods || []).filter(p => p && p.start && p.end && !p.manual)
    .map(p => ({ start: p.start, end: p.end }))
    .sort((a, b) => a.start.localeCompare(b.start));
  const out = [];
  for (const p of list) {
    const last = out[out.length - 1];
    if (last && ms(p.start) - ms(last.end) <= MERGE_GAP_SEC * 1000 && ms(p.start) >= ms(last.start)) {
      if (ms(p.end) > ms(last.end)) last.end = p.end;
    } else out.push(p);
  }
  return out;
}

/**
 * Engine "on" events that no "off" ever followed. Two kinds:
 *  noOff    - the last on, nothing after it
 *  doubleOn - an on followed by another on: the off in between was never logged
 * `recent` marks a trailing on that is younger than STALE_OPEN_H (the engine may be running now).
 * `suggestEnd` is the end of an RPM-detected run that started near the on, when there is one.
 */
function findOpen(events, auto, now) {
  const sorted = (events || []).filter(e => e && e.time && (e.engineState === 'on' || e.engineState === 'off'))
    .sort((a, b) => a.time.localeCompare(b.time));
  const open = [];
  let on = null;
  const push = (ev, kind, until) => {
    const cover = (auto || []).find(a => Math.abs(ms(a.start) - ms(ev.time)) <= OVERLAP_TOL_MS * 2);
    open.push({
      start: ev.time, kind, until: until || null,
      recent: kind === 'noOff' && (now - ms(ev.time)) < STALE_OPEN_H * 3600000,
      suggestEnd: cover ? cover.end : null,
      logFile: ev._file || null
    });
  };
  for (const ev of sorted) {
    if (ev.engineState === 'on') { if (on) push(on, 'doubleOn', ev.time); on = ev; }
    else on = null;
  }
  if (on) push(on, 'noOff', null);
  return open;
}

/**
 * Pair manual on/off events (already time-sorted or not) into runs.
 * Duration: both readings typed (and neither a mere suggestion) → their difference, never
 * negative; otherwise wall-clock time. Runs longer than maxHours are a missed "off".
 */
function pairManual(events, overrides, maxHours) {
  const sorted = (events || []).filter(e => e && e.time && (e.engineState === 'on' || e.engineState === 'off'))
    .sort((a, b) => a.time.localeCompare(b.time));
  const runs = [];
  let on = null;
  for (const ev of sorted) {
    if (ev.engineState === 'on') { on = ev; continue; }
    if (!on) continue;
    const rd = e => {
      if (overrides && overrides[e.time] !== undefined) return { h: overrides[e.time], est: false };
      if (e.engineHours !== undefined && e.engineHours !== null) return { h: e.engineHours, est: !!e.engineHoursEst };
      return null;
    };
    const a = rd(on), b = rd(ev);
    const wall = (ms(ev.time) - ms(on.time)) / 3600000;
    let dur = null;
    if (a && b && !a.est && !b.est) {
      const diff = b.h - a.h;
      if (diff < maxHours) dur = Math.max(0, diff);
    }
    if (dur === null && wall > 0 && wall < maxHours) dur = wall;
    if (dur !== null) {
      runs.push({
        start: on.time, end: ev.time, source: 'manual', dur,
        startRead: a, endRead: b
      });
    }
    on = null;
  }
  return runs;
}

/**
 * @param {object} o
 * @param {Array}  o.manualEvents  engine events with engineState (+ engineHours, engineHoursEst)
 * @param {object} o.overrides     { eventTime: hours } verified readings placed on any event
 * @param {Array}  o.autoPeriods   [{start,end}] RPM-detected runs, all logs
 * @param {Array}  o.legacy        [{time,hours}] verified readings from old engine-hours.json
 * @param {number} o.base          configured base hours
 * @param {number} [o.maxHours=48]
 * @returns {{runs:Array, byTime:Object, total:number, meterAt:function}}
 */
function buildTimeline(o) {
  const maxHours = o.maxHours || 48;
  const overrides = o.overrides || {};
  const manual = pairManual(o.manualEvents, overrides, maxHours);

  const mergedAuto = mergeAutoPeriods(o.autoPeriods);
  const auto = filterAutoPeriods(mergedAuto)
    .filter(a => !manual.some(m => ms(a.start) < ms(m.end) + OVERLAP_TOL_MS && ms(a.end) > ms(m.start) - OVERLAP_TOL_MS))
    .map(a => {
      const rd = t => overrides[t] !== undefined ? { h: overrides[t], est: false } : null;
      return {
        start: a.start, end: a.end, source: 'auto',
        dur: (ms(a.end) - ms(a.start)) / 3600000,
        startRead: rd(a.start), endRead: rd(a.end)
      };
    });

  const runs = manual.concat(auto).sort((a, b) => a.start.localeCompare(b.start));

  // Legacy readings only count when they are not simply a copy of an event we already have.
  const evTimes = (o.manualEvents || []).map(e => ms(e.time)).filter(n => !isNaN(n));
  const points = (o.legacy || [])
    .filter(l => l && l.time && l.hours > 0 && !evTimes.some(t => Math.abs(t - ms(l.time)) < LEGACY_DUP_MS))
    .map(l => ({ point: true, start: l.time, hours: l.hours }));

  const items = runs.concat(points).sort((a, b) =>
    a.start.localeCompare(b.start) || ((a.point ? 0 : 1) - (b.point ? 0 : 1)));

  const anyReading = points.length > 0 || runs.some(r => (r.startRead && !r.startRead.est) || (r.endRead && !r.endRead.est));

  // Forward pass.
  let m = anyReading ? null : (o.base || 0);
  const states = [];      // [{t, m}] meter after each item, for meterAt()
  for (const it of items) {
    if (it.point) { m = it.hours; states.push({ t: ms(it.start), m }); continue; }
    const sr = it.startRead, er = it.endRead;
    if (sr && !sr.est) { it.startM = sr.h; it.startV = true; }
    else { it.startM = m; it.startV = false; }
    if (er && !er.est) { it.endM = er.h; it.endV = true; }
    else if (it.startM !== null && it.startM !== undefined) { it.endM = it.startM + it.dur; it.endV = false; }
    else { it.endM = null; it.endV = false; }
    m = it.endM;
    states.push({ t: ms(it.end), m });
  }

  // Backward pass for runs that precede the first reading.
  if (anyReading) {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.point) continue;
      if (it.endM === null || it.endM === undefined) {
        const next = items.slice(i + 1).find(x => x.point ? x.hours !== undefined : (x.startM !== null && x.startM !== undefined));
        if (!next) continue;
        it.endM = next.point ? next.hours : next.startM;
        it.endV = false;
      }
      if (it.startM === null || it.startM === undefined) it.startM = it.endM - it.dur;
    }
    // states of the early items are unknown until now — rebuild them.
    states.length = 0;
    for (const it of items) states.push({ t: it.point ? ms(it.start) : ms(it.end), m: it.point ? it.hours : it.endM });
  }

  const byTime = {};
  for (const it of runs) {
    if (it.startM !== null && it.startM !== undefined) byTime[it.start] = { h: r2(it.startM), v: !!it.startV, src: it.source };
    if (it.endM !== null && it.endM !== undefined) byTime[it.end] = { h: r2(it.endM), v: !!it.endV, src: it.source };
  }

  let total = r2(o.base || 0);
  for (let i = states.length - 1; i >= 0; i--) {
    if (states[i].m !== null && states[i].m !== undefined) { total = r2(states[i].m); break; }
  }

  // Is the current total a person's reading, or an estimate built on top of one?
  // lastVerified = the most recent reading a person typed (its value and when).
  let lastVerified = null, totalVerified = false;
  for (const it of items) {
    if (it.point) { lastVerified = { hours: r2(it.hours), time: it.start }; totalVerified = true; continue; }
    if (it.startV) { lastVerified = { hours: r2(it.startM), time: it.start }; }
    if (it.endV) { lastVerified = { hours: r2(it.endM), time: it.end }; totalVerified = true; }
    else totalVerified = false;
  }
  if (!lastVerified) totalVerified = false;

  /** Meter value as of an instant (ISO string or ms): the state after the last item at or before it. */
  function meterAt(t) {
    const x = typeof t === 'number' ? t : ms(t);
    let val = null;
    for (const s of states) {
      if (s.t <= x) { if (s.m !== null && s.m !== undefined) val = s.m; } else break;
    }
    return val === null ? null : r2(val);
  }

  return {
    runs: runs.map(r => ({
      start: r.start, end: r.end, source: r.source, hours: r2(r.dur),
      startM: r.startM == null ? null : r2(r.startM), endM: r.endM == null ? null : r2(r.endM),
      startV: !!r.startV, endV: !!r.endV
    })),
    byTime, total, totalVerified, lastVerified, meterAt,
    open: findOpen(o.manualEvents, mergedAuto, o.now || Date.now())
  };
}

module.exports = { MIN_RUN_SEC, MERGE_GAP_SEC, STALE_OPEN_H, mergeAutoPeriods, filterAutoPeriods, pairManual, findOpen, buildTimeline };
