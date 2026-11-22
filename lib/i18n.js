'use strict';

/**
 * UI and event-string translations.
 *
 * The texts live in JSON files, not in code:
 *   lang/<code>.json              shipped with the plugin (en, nl)
 *   <logDirectory>/lang/<code>.json   added or overridden by the user, survives plugin updates
 *
 * Add a language by dropping a file in either place and restarting SignalK. See lang/README.md.
 * `npm run check-lang` lists missing and unknown keys per language.
 *
 * tr() falls back to English for any key missing in the chosen language,
 * and to the key itself if English doesn't have it either. Positional
 * placeholders {0}, {1}, ... are substituted from the trailing args.
 *
 * Everything is read from local disk, once, at start. No network, no runtime translation.
 */

const fs = require('fs');
const path = require('path');

const BUILTIN_DIR = path.join(__dirname, '..', 'lang');
const CODE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

// Filled by loadLanguages(); the object identity stays the same so importers keep working.
const LANG = {};
const _sepCache = {};   // decimal separator per language

function readDir(dir, into, warn) {
  let files;
  try { files = fs.readdirSync(dir); } catch (e) { return 0; }
  let n = 0;
  for (const f of files) {
    const m = f.match(/^(.+)\.json$/);
    if (!m || !CODE_RE.test(m[1])) continue;
    try {
      const dict = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (!dict || typeof dict !== 'object' || Array.isArray(dict)) throw new Error('not an object');
      const clean = {};
      for (const [k, v] of Object.entries(dict)) if (typeof v === 'string') clean[k] = v;
      // A user file with the same code overrides key by key; keys it leaves out keep the shipped text.
      into[m[1]] = Object.assign(into[m[1]] || {}, clean);
      if (!into[m[1]]._name) into[m[1]]._name = m[1];
      n++;
    } catch (e) {
      if (warn) warn('Language file ' + path.join(dir, f) + ' skipped: ' + e.message);
    }
  }
  return n;
}

/**
 * (Re)load every language. userDir is optional; a broken file is skipped with a warning,
 * it never takes the plugin down. English must exist, it is the fallback for everything.
 */
function loadLanguages(userDir, warn) {
  for (const k of Object.keys(LANG)) delete LANG[k];
  for (const k of Object.keys(_sepCache)) delete _sepCache[k];
  readDir(BUILTIN_DIR, LANG, warn);
  if (userDir) readDir(userDir, LANG, warn);
  if (!LANG.en) { LANG.en = { _name: 'English' }; if (warn) warn('lang/en.json missing — texts will show as keys'); }
  return Object.keys(LANG);
}

loadLanguages();

/** Decimal separator of a language ("," for nl, "." for en). From _locale in the language file, else its code. */
function decimalSep(lang) {
  if (_sepCache[lang]) return _sepCache[lang];
  let sep = '.';
  try {
    const loc = (LANG[lang] && LANG[lang]._locale) || lang;
    const part = new Intl.NumberFormat(loc).formatToParts(1.1).find(x => x.type === 'decimal');
    if (part) sep = part.value;
  } catch (e) { /* unknown locale: keep the dot */ }
  return (_sepCache[lang] = sep);
}
// loadLanguages() may change locales: forget the cache.

function substitute(dict, key, args, fmt) {
  let s = dict[key] || LANG.en[key] || key;
  args.forEach((a, i) => { s = s.replace(`{${i}}`, fmt ? fmt(a) : a); });
  return s;
}

/** Text for a key. Numbers in the arguments follow the language: 12.3 reads 12,3 in Dutch. */
function tr(lang, key, ...args) {
  const dict = LANG[lang] || LANG.en;
  const sep = decimalSep(LANG[lang] ? lang : 'en');
  const fmt = a => {
    if (sep === '.') return a;
    if (typeof a === 'number' || (typeof a === 'string' && /^[+-]?\d+\.\d+$/.test(a))) return String(a).replace('.', sep);
    return a;
  };
  return substitute(dict, key, args, fmt);
}

/** A number written the way the language writes it: fmtNum('nl', 12.34, 1) -> "12,3". d = decimals (omit to keep them as they are). */
function fmtNum(lang, v, d) {
  if (v === null || v === undefined || v === '' || isNaN(+v)) return '—';
  const str = d === undefined ? String(+v) : (+v).toFixed(d);
  const sep = decimalSep(LANG[lang] ? lang : 'en');
  return sep === '.' ? str : str.replace('.', sep);
}

/** Same text with the numbers untouched: the key that notes written before this change were saved under. */
function trRaw(lang, key, ...args) {
  return substitute(LANG[lang] || LANG.en, key, args, null);
}

/**
 * Events are stored language-neutral: automatic events carry detailKey + detailArgs,
 * manual engine events carry only engineState. Text is produced here, at display
 * time, in whatever language the reader asks for.
 *
 * Older data still holds translated text (manual engine events saved with the
 * default "Engine started" / "Motor gestart" text), so those default texts, in any
 * language, are recognised and shown in the reader's language too. Text the user
 * typed themselves is returned untouched.
 */
function isDefaultEngineText(text) {
  if (!text) return false;
  return Object.values(LANG).some(l => text === l.engineStarted || text === l.engineStopped);
}

// Stationary events that know where they are get a text with the place in it. The detailKey
// itself stays the same, so notes keep finding their event whether or not a place is named.
const PLACE_KEYS = { anchorDropped: 'anchorDroppedAt', mooredStart: 'mooredStartAt', stationaryStart: 'stationaryStartAt' };

function eventText(ev, lang) {
  if (!ev) return '';
  if (ev.detailKey && ev.place && PLACE_KEYS[ev.detailKey]) {
    return tr(lang, PLACE_KEYS[ev.detailKey], ...(ev.detailArgs || []), ev.place);
  }
  if (ev.detailKey) return tr(lang, ev.detailKey, ...(ev.detailArgs || []));
  if (ev.type === 'engine' && ev.engineState && (!ev.detail || isDefaultEngineText(ev.detail))) {
    return tr(lang, ev.engineState === 'on' ? 'engineStarted' : 'engineStopped');
  }
  return ev.detail || '';
}

/** Copies of the events with `detail` filled in, for exports, reports and notifications. */
function localizeEvents(events, lang) {
  return (events || []).map(ev => Object.assign({}, ev, { detail: eventText(ev, lang) }));
}

module.exports = { LANG, loadLanguages, tr, trRaw, fmtNum, eventText, localizeEvents, isDefaultEngineText, PLACE_KEYS };
