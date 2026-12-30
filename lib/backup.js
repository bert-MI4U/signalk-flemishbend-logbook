'use strict';

/**
 * Back-up and restore of everything a person typed in or chose: events and notes of every day,
 * engine data, named places, harbour additions, crew, voyages and settings.
 *
 * Not included: the logs themselves (large, and kept by the log rotation/USB copy), and everything
 * the plugin can rebuild (statistics caches, the engine run index, map tiles).
 *
 * A back-up is ONE readable JSON file: { kind, version, created, files: { "<name>": <content> } }.
 * Restoring puts each file back, after saving what is there now to backups/pre-restore-*.json,
 * so a restore can itself be undone.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const KIND = 'sailing-log-backup';
const VERSION = 1;
const KEEP = 10;                                   // saved back-ups kept per folder (pre-restore copies are separate)
const SAVED_RE = /^(backup|pre-restore)-\d{8}-\d{6}\.json$/;
// Only these file names are ever read or written. Nothing else can be smuggled in through a restore.
const DATA_RE = /^(nmea0183_[A-Za-z0-9_.-]+\.events\.json|engine\.json|engine-hours\.json|places\.json|harbors\.json|crew\.json|settings\.json|voyages\.json)$/;
const MAX_RESTORE_BYTES = 40 * 1024 * 1024;

function stamp(d) {
  const p = (n, l) => String(n).padStart(l || 2, '0');
  d = d || new Date();
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/** Read every data file from the log directory into a bundle. */
async function collect(logDir, pluginVersion) {
  const files = {};
  let names = [];
  try { names = await fsp.readdir(logDir); } catch (e) { /* empty */ }
  for (const n of names.sort()) {
    if (!DATA_RE.test(n)) continue;
    try { files[n] = JSON.parse(await fsp.readFile(path.join(logDir, n), 'utf8')); }
    catch (e) { /* unreadable or corrupt: leave it out rather than fail the whole back-up */ }
  }
  return { kind: KIND, version: VERSION, plugin: pluginVersion || null, created: new Date().toISOString(), files };
}

/** Check that something is a back-up this plugin can restore. Returns the list of file names. */
function validate(bundle) {
  if (!bundle || typeof bundle !== 'object' || bundle.kind !== KIND) throw new Error('Not a signalk-flemishbend-logbook back-up file');
  if (typeof bundle.version !== 'number' || bundle.version > VERSION) throw new Error('Back-up is from a newer version of the plugin');
  if (!bundle.files || typeof bundle.files !== 'object') throw new Error('Back-up contains no files');
  const names = Object.keys(bundle.files);
  for (const n of names) {
    if (!DATA_RE.test(n)) throw new Error('Unexpected file in back-up: ' + n.slice(0, 80));
    if (bundle.files[n] === null || typeof bundle.files[n] !== 'object') throw new Error('Invalid content for ' + n);
  }
  return names;
}

async function writeAtomic(fp, text) {
  const tmp = fp + '.' + process.pid + '.tmp';
  await fsp.writeFile(tmp, text);
  await fsp.rename(tmp, fp);
}

/** Keep only the newest `keep` back-ups of a kind in a folder. */
async function prune(dir, prefix, keep) {
  let names = [];
  try { names = (await fsp.readdir(dir)).filter(n => SAVED_RE.test(n) && n.startsWith(prefix + '-')).sort(); } catch (e) { return; }
  for (const n of names.slice(0, Math.max(0, names.length - keep))) { try { await fsp.unlink(path.join(dir, n)); } catch (e) { /* ignore */ } }
}

/**
 * Save a back-up to logDir/backups and to every extra folder (a USB stick).
 * Returns [{ dir, ok, name?, error? }]; a missing USB stick is reported, it never throws.
 */
async function save(logDir, extraDirs, pluginVersion, prefix) {
  prefix = prefix || 'backup';
  const bundle = await collect(logDir, pluginVersion);
  const text = JSON.stringify(bundle);
  const name = `${prefix}-${stamp()}.json`;
  const targets = [path.join(logDir, 'backups')].concat((extraDirs || []).filter(Boolean));
  const out = [];
  for (const dir of targets) {
    try {
      if (dir !== targets[0]) {
        // like the log directory: a missing parent folder means the stick is not plugged in, not "create it"
        if (!fs.existsSync(path.dirname(dir))) throw new Error('folder not available (USB stick plugged in?)');
      }
      await fsp.mkdir(dir, { recursive: true });
      await writeAtomic(path.join(dir, name), text);
      await prune(dir, prefix, prefix === 'backup' ? KEEP : 5);
      out.push({ dir, ok: true, name, files: Object.keys(bundle.files).length });
    } catch (e) { out.push({ dir, ok: false, error: e.message }); }
  }
  return out;
}

/** Saved back-ups in the given folders, newest first. */
async function list(dirs) {
  const rows = [];
  for (const dir of dirs.filter(Boolean)) {
    let names = [];
    try { names = (await fsp.readdir(dir)).filter(n => SAVED_RE.test(n)); } catch (e) { continue; }
    for (const n of names) {
      try {
        const st = await fsp.stat(path.join(dir, n));
        rows.push({ name: n, dir, size: st.size, time: st.mtime.toISOString(), kind: n.startsWith('pre-restore') ? 'pre-restore' : 'backup' });
      } catch (e) { /* gone */ }
    }
  }
  return rows.sort((a, b) => b.time.localeCompare(a.time));
}

/** Load a saved back-up by name from the first folder that has it. */
async function load(dirs, name) {
  if (!SAVED_RE.test(name || '')) throw new Error('Invalid back-up name');
  for (const dir of dirs.filter(Boolean)) {
    try {
      const fp = path.join(dir, name);
      const st = await fsp.stat(fp);
      if (st.size > MAX_RESTORE_BYTES) throw new Error('Back-up too large');
      return JSON.parse(await fsp.readFile(fp, 'utf8'));
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  throw new Error('Back-up not found');
}

/** Put a back-up's files back. The current data is saved first (pre-restore-*.json). */
async function restore(logDir, bundle, pluginVersion) {
  const names = validate(bundle);
  const safety = await save(logDir, [], pluginVersion, 'pre-restore');
  if (!safety[0] || !safety[0].ok) throw new Error('Could not save the current data first: ' + (safety[0] && safety[0].error));
  for (const n of names) await writeAtomic(path.join(logDir, n), JSON.stringify(bundle.files[n], null, 2));
  return { restored: names.length, safety: safety[0].name };
}

const LOG_RE = /^nmea0183_[A-Za-z0-9_.-]+\.log(\.gz)?$/;
const MAX_ZIP_BYTES = 3.8 * 1024 * 1024 * 1024;     // classic ZIP limit is 4 GB

/** The raw log files (not statistics, not trash), for a download that includes the logs. */
async function listLogs(logDir) {
  let names = [];
  try { names = await fsp.readdir(logDir); } catch (e) { return []; }
  const out = [];
  for (const n of names.sort()) {
    if (!LOG_RE.test(n)) continue;
    try { const st = await fsp.stat(path.join(logDir, n)); out.push({ name: n, file: path.join(logDir, n), size: st.size, mtime: st.mtime }); }
    catch (e) { /* gone */ }
  }
  return out;
}

module.exports = { listLogs, LOG_RE, MAX_ZIP_BYTES, KIND, VERSION, SAVED_RE, DATA_RE, MAX_RESTORE_BYTES, collect, validate, save, list, load, restore };
