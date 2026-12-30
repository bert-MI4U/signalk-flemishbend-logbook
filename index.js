'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { generateChecksum } = require('./lib/checksum');
const C = require('./lib/constants');
const {
  chooseObservationTimestamp,
  timestampFromSignalKState,
  timestampForLogFilename,
  nmeaDateTime
} = require('./lib/timestamps');

// Translations live in lang/*.json (and <logDirectory>/lang/*.json) — add a language there, not here.
const { LANG, tr, trRaw, fmtNum, eventText, localizeEvents, loadLanguages } = require('./lib/i18n');
const { createTileCache } = require('./lib/tiles');
const BACKUP = require('./lib/backup');
const { writeZip } = require('./lib/zipstream');
const PKG_VERSION = (() => { try { return require('./package.json').version; } catch (e) { return null; } })();

module.exports = function (app) {
  const plugin = {};
  plugin.id = 'signalk-flemishbend-logbook';
  plugin.name = C.APP_NAME;
  plugin.description = 'signalk-flemishbend-logbook: automatic sailing log and analysis: NMEA0183 logging, GPS tracks and voyages, crew, engine hours, weather, replay, tack/gybe and polar performance analysis.';

  // Header title: the user's own displayTitle, unless it is still the old default
  // (saved into the config file by earlier versions of the Plugin Config form).
  function appTitle() {
    const t = String((config && config.displayTitle) || '').trim();
    return (!t || C.LEGACY_APP_TITLES.includes(t)) ? C.APP_TITLE_DEFAULT : t;
  }

  let unsubscribe = null, currentLogDate = null, currentWriteStream = null;
  let logDir = null, config = {}, sentenceStats = {}, statusInterval = null;
  let tileCache = null;
  let backupTimer = null;
  let usbFallbackActive = false; // true when configured logDirectory was unreachable at start
  let publicServer = null;
  let currentFileSize = 0, currentFilePart = 0;

  const aisLastSeen = {};
  let vdoLastSeen = 0;
  let hasRMC = false;
  let throttledCount = 0, dedupCount = 0;
  let lastSentenceTime = 0;

  // ── Language ────────────────────────────────────────────────────
  // The language is chosen in the web UI, per device. Stored events are language-neutral
  // (see lib/parser.js) and translated by whoever displays them, so nothing in the data
  // depends on a server-wide language any more.
  // This default only covers text that has no reader at hand: notifications published to
  // SignalK, and reports/exports requested without ?lang=. It follows the language last
  // chosen in the web UI (settings.json next to the logs); a language still set in an
  // older Plugin Config is used until then.
  function settingsPath() { return path.join(logDir, 'settings.json'); }
  function readSettings() { return logDir ? readJSON(settingsPath(), {}) : {}; }
  function lang() {
    return [readSettings().language, config.language].find(c => c && LANG[c]) || 'en';
  }
  function t(key, ...args) { return tr(lang(), key, ...args); }
  /** Language for one request: ?lang=xx from the browser, else the server default. */
  function reqLang(url) {
    const q = url && url.searchParams ? url.searchParams.get('lang') : null;
    return (q && LANG[q]) ? q : lang();
  }

  const { parseLogFile, parseLogFileAsync } = require('./lib/parser');
  const { fetchWeather } = require('./lib/weather');
  const { toGPX, toCSV } = require('./lib/export');

  const SENTENCE_TYPES = C.SENTENCE_TYPES;

  // ── Delta input system (SignalK universal mode) ──────────────────
  let deltaState = {};   // accumulated latest values from SignalK
  let deltaMetadata = {}; // path -> observation/delta/reception/source metadata
  let deltaInterval = null;
  let deltaUnsubscribes = [];


  function pad2(n) { return String(Math.floor(n)).padStart(2, '0'); }
  function pad3(n) { return String(Math.floor(n)).padStart(3, '0'); }

  function latToNmea(lat) {
    const d = Math.floor(Math.abs(lat));
    const m = (Math.abs(lat) - d) * 60;
    return `${pad2(d)}${m.toFixed(4)},${lat >= 0 ? 'N' : 'S'}`;
  }
  function lonToNmea(lon) {
    const d = Math.floor(Math.abs(lon));
    const m = (Math.abs(lon) - d) * 60;
    return `${pad3(d)}${m.toFixed(4)},${lon >= 0 ? 'E' : 'W'}`;
  }

  const R2D = C.R2D;
  const MS2KN = C.MS2KN;
  const K2C = C.K2C;
  const PA2MBAR = C.PA2MBAR;

  /**
   * Generate NMEA0183 sentences from accumulated SignalK delta state.
   * Called periodically in delta input mode. Converts SI units back to NMEA conventions.
   */
  function generateDeltaSentences() {
    const s = deltaState;
    const positionMeta = deltaMetadata['navigation.position'];
    const positionTimestamp = chooseObservationTimestamp(positionMeta);
    const sentenceTimestamp = positionTimestamp ? positionTimestamp.toISOString() : new Date().toISOString();
    const { hhmmss, ddmmyy } = nmeaDateTime(sentenceTimestamp);
    const sentences = [];

    // RMC — position, speed, course
    if (s.lat !== undefined && s.lon !== undefined) {
      const sog = s.sog !== undefined ? (s.sog * MS2KN).toFixed(1) : '';
      const cog = s.cog !== undefined ? (s.cog * R2D).toFixed(1) : '';
      sentences.push(generateChecksum(`$GPRMC,${hhmmss},A,${latToNmea(s.lat)},${lonToNmea(s.lon)},${sog},${cog},${ddmmyy},,,A`));
    }

    // GGA — fix quality
    if (s.lat !== undefined && s.lon !== undefined) {
      const sats = s.satellites || 8;
      sentences.push(generateChecksum(`$GPGGA,${hhmmss},${latToNmea(s.lat)},${lonToNmea(s.lon)},2,${sats},0.9,2.5,M,,M,,`));
    }

    // HDG — heading
    if (s.headingMag !== undefined) {
      const hdg = (s.headingMag * R2D).toFixed(1);
      const variation = s.variation !== undefined ? (Math.abs(s.variation * R2D)).toFixed(1) + ',' + (s.variation >= 0 ? 'E' : 'W') : ',';
      sentences.push(generateChecksum(`$IIHDG,${hdg},,${variation}`));
    }

    // MWV — true wind
    if (s.tws !== undefined && s.twa !== undefined) {
      const kn = (s.tws * MS2KN).toFixed(1);
      const angle = (s.twa * R2D).toFixed(1);
      sentences.push(generateChecksum(`$IIMWV,${angle},T,${kn},N,A`));
    }

    // MWV — apparent wind
    if (s.aws !== undefined && s.awa !== undefined) {
      const kn = (s.aws * MS2KN).toFixed(1);
      const angle = (s.awa * R2D).toFixed(1);
      sentences.push(generateChecksum(`$IIMWV,${angle},R,${kn},N,A`));
    }

    // DBT — depth
    if (s.depth !== undefined) {
      const m = s.depth.toFixed(1);
      const ft = (s.depth * 3.28084).toFixed(1);
      const fa = (s.depth / 1.8288).toFixed(1);
      sentences.push(generateChecksum(`$IIDBT,${ft},f,${m},M,${fa},F`));
    }

    // RSA — rudder angle
    if (s.rudder !== undefined) {
      const angle = (s.rudder * R2D).toFixed(1);
      sentences.push(generateChecksum(`$IIRSA,${angle},A,,V`));
    }

    // XTE — cross-track error
    if (s.xte !== undefined) {
      const nm = Math.abs(s.xte / 1852).toFixed(3); // meters to nm
      const dir = s.xte >= 0 ? 'R' : 'L';
      sentences.push(generateChecksum(`$GPXTE,A,A,${nm},${dir},N,A`));
    }

    // RPM — engine revolutions
    if (s.rpm !== undefined) {
      sentences.push(generateChecksum(`$IIRPM,E,1,${Math.round(s.rpm)},,A`));
    }

    // XDR voltage — battery
    if (s.batteryVoltage !== undefined) {
      sentences.push(generateChecksum(`$IIXDR,V,${s.batteryVoltage.toFixed(2)},V,BATT`));
    }

    // MTA — air temperature
    if (s.airTemp !== undefined) {
      const c = (s.airTemp + K2C).toFixed(1);
      sentences.push(generateChecksum(`$IIMTA,${c},C`));
    }

    // MTW — water temperature
    if (s.waterTemp !== undefined) {
      const c = (s.waterTemp + K2C).toFixed(1);
      sentences.push(generateChecksum(`$IIMTW,${c},C`));
    }

    // MDA — barometric pressure + air temp
    if (s.pressure !== undefined) {
      const mbar = s.pressure * PA2MBAR;
      const bar = mbar / 1000;
      const inHg = mbar * 0.02953;
      const tempC = s.airTemp !== undefined ? (s.airTemp + K2C).toFixed(1) : '';
      sentences.push(generateChecksum(`$IIMDA,${inHg.toFixed(4)},I,${bar.toFixed(4)},B,${tempC},C,,C,,,,,,,,,,`));
    }

    // VHW — water speed
    if (s.stw !== undefined) {
      const kn = (s.stw * MS2KN).toFixed(1);
      const hdg = s.headingMag !== undefined ? (s.headingMag * R2D).toFixed(1) : '';
      sentences.push(generateChecksum(`$IIVHW,${hdg},T,,M,${kn},N,,K`));
    }

    // XDR fuel level
    if (s.fuelLevel !== undefined) {
      const pct = Math.round(s.fuelLevel * 100);
      sentences.push(generateChecksum(`$IIXDR,V,${pct},%,FUEL`));
    }

    // XDR battery current
    if (s.batteryCurrent !== undefined) {
      sentences.push(generateChecksum(`$IIXDR,I,${s.batteryCurrent.toFixed(1)},A,BATT`));
    }

    // XDR state of charge
    if (s.soc !== undefined) {
      const pct = Math.round(s.soc * 100);
      sentences.push(generateChecksum(`$IIXDR,G,${pct},%,SOC`));
    }

    // XDR charger current
    if (s.chargerCurrent !== undefined) {
      sentences.push(generateChecksum(`$IIXDR,I,${s.chargerCurrent.toFixed(1)},A,CHG`));
    }

    // Write all generated sentences
    for (const sentence of sentences) {
      handleSentence(sentence, sentenceTimestamp);
    }
  }

  /**
   * Start SignalK delta input mode: subscribe to self paths via streambundle,
   * accumulate state, and periodically generate NMEA0183 sentences.
   * Also sets up hybrid AIS passthrough (raw VDM + SignalK vessels polling).
   */
  function startDeltaInput() {
    deltaState = {};
    deltaMetadata = {};
    const bus = app.streambundle;
    if (!bus) {
      app.error('SignalK streambundle not available — falling back to NMEA0183');
      app.on('nmea0183', handleSentence);
      unsubscribe = () => app.removeListener('nmea0183', handleSentence);
      return;
    }

    const pathMap = {
      'navigation.position':             v => { if (v) { deltaState.lat = v.latitude; deltaState.lon = v.longitude; } },
      'navigation.speedOverGround':       v => { deltaState.sog = v; },
      'navigation.courseOverGroundTrue':   v => { deltaState.cog = v; },
      'navigation.headingMagnetic':       v => { deltaState.headingMag = v; },
      'navigation.magneticVariation':     v => { deltaState.variation = v; },
      'environment.wind.speedTrue':       v => { deltaState.tws = v; },
      'environment.wind.angleTrueWater':  v => { deltaState.twa = v; },
      'environment.wind.speedApparent':   v => { deltaState.aws = v; },
      'environment.wind.angleApparent':   v => { deltaState.awa = v; },
      'environment.depth.belowTransducer':v => { deltaState.depth = v; },
      'steering.rudderAngle':             v => { deltaState.rudder = v; },
      'navigation.courseRhumbline.crossTrackError': v => { deltaState.xte = v; },
      'environment.outside.temperature':  v => { deltaState.airTemp = v; },
      'environment.water.temperature':    v => { deltaState.waterTemp = v; },
      'environment.outside.pressure':     v => { deltaState.pressure = v; },
      'navigation.speedThroughWater':     v => { deltaState.stw = v; },
      'navigation.gnss.satellites':       v => { deltaState.satellites = v; },
      'tanks.fuel.0.currentLevel':        v => { deltaState.fuelLevel = v; },
      'electrical.batteries.0.current':   v => { deltaState.batteryCurrent = v; },
      'electrical.batteries.0.capacity.stateOfCharge': v => { deltaState.soc = v; },
      'electrical.batteries.0.temperature': v => { deltaState.batteryTemp = v; },
      'electrical.chargers.0.current':    v => { deltaState.chargerCurrent = v; },
    };

    for (const [skPath, handler] of Object.entries(pathMap)) {
      try {
        const stream = bus.getSelfStream(skPath);
        if (stream) {
          deltaUnsubscribes.push(stream.onValue((v, ...args) => {
            if (v !== null && v !== undefined) {
              const receptionTimestamp = new Date();
              let state = null;
              try {
                state = typeof app.getSelfPath === 'function' ? app.getSelfPath(skPath) : null;
              } catch (e) { state = null; }
              if ((!state || !state.timestamp) && args[0]) {
                state = { timestamp: args[0], value: v };
              }
              const meta = timestampFromSignalKState(state, receptionTimestamp);
              deltaMetadata[skPath] = meta;
              handler(v);
            }
          }));
        }
      } catch (e) { app.debug(`Delta: could not subscribe to ${skPath}: ${e.message}`); }
    }

    // Subscribe to propulsion RPM (dynamic path)
    try {
      const propStream = bus.getSelfStream('propulsion.0.revolutions');
      if (propStream) {
        deltaUnsubscribes.push(propStream.onValue(v => {
          if (v !== null && v !== undefined) {
            deltaState.rpm = v * 60; // Hz to RPM
            let state = null;
            try { state = app.getSelfPath('propulsion.0.revolutions'); } catch (e) {}
            deltaMetadata['propulsion.0.revolutions'] =
              timestampFromSignalKState(state, new Date());
          }
        }));
      }
    } catch (e) { app.debug(`Delta: propulsion subscribe failed: ${e.message}`); }

    // Subscribe to battery voltage (dynamic path)
    try {
      const battStream = bus.getSelfStream('electrical.batteries.0.voltage');
      if (battStream) {
        deltaUnsubscribes.push(battStream.onValue(v => {
          if (v !== null && v !== undefined) {
            deltaState.batteryVoltage = v;
            let state = null;
            try { state = app.getSelfPath('electrical.batteries.0.voltage'); } catch (e) {}
            deltaMetadata['electrical.batteries.0.voltage'] =
              timestampFromSignalKState(state, new Date());
          }
        }));
      }
    } catch (e) { app.debug(`Delta: battery subscribe failed: ${e.message}`); }

    // Periodic sentence generation
    const intervalSec = config.deltaIntervalSec || 10;
    deltaInterval = setInterval(() => {
      if (deltaState.lat !== undefined) { // Only generate if we have position
        generateDeltaSentences();
      }
    }, intervalSec * 1000);

    // Hybrid: also capture raw AIS + DSC sentences (not available via delta stream)
    const aisPassthrough = function(s) {
      if (!s || typeof s !== 'string') return;
      const t = s.trim();
      if (t.startsWith('!AIVDM') || t.startsWith('!AIVDO') || t.startsWith('$CDDSC')) {
        handleSentence(s);
      }
    };
    app.on('nmea0183', aisPassthrough);
    deltaUnsubscribes.push(() => app.removeListener('nmea0183', aisPassthrough));

    // Subscribe to AIS vessel data from SignalK (for NMEA2000 boats without raw VDM)
    const aisVesselState = {}; // mmsi -> {lat, lon, sog, cog, lastSent}
    const aisInterval = Math.max((config.aisThrottleSec || 30), 10) * 1000;
    try {
      const vesselSub = app.streambundle.getAvailablePaths()
        .filter(p => p.startsWith('navigation.position') || p.startsWith('navigation.speedOverGround') || p.startsWith('navigation.courseOverGroundTrue'));

      // Use SignalK API for vessel positions if streambundle doesn't cover other vessels
      const aisCheckInterval = setInterval(() => {
        try {
          const vessels = app.getPath('/vessels');
          if (!vessels) return;
          const selfId = app.selfId;
          const now = Date.now();
          for (const [id, vessel] of Object.entries(vessels)) {
            if (id === selfId || id === 'self') continue;
            // Extract MMSI from URN
            const mmsiMatch = id.match(/urn:mrn:(?:imo:)?mmsi:(\d+)/);
            if (!mmsiMatch) continue;
            const mmsi = mmsiMatch[1];
            // Throttle per vessel
            const prev = aisVesselState[mmsi];
            if (prev && (now - prev.lastSent) < aisInterval) continue;
            // Get position
            const pos = vessel.navigation && vessel.navigation.position && vessel.navigation.position.value;
            if (!pos || !pos.latitude || !pos.longitude) continue;
            const sog = vessel.navigation && vessel.navigation.speedOverGround && vessel.navigation.speedOverGround.value;
            const cog = vessel.navigation && vessel.navigation.courseOverGroundTrue && vessel.navigation.courseOverGroundTrue.value;
            const sogKn = (sog !== null && sog !== undefined) ? (sog * 1.94384).toFixed(1) : '';
            const cogDeg = (cog !== null && cog !== undefined) ? (cog * 180 / Math.PI).toFixed(1) : '';
            // Generate $SKAIS sentence
            const sentence = generateChecksum(`$SKAIS,${mmsi},${latToNmea(pos.latitude)},${lonToNmea(pos.longitude)},${sogKn},${cogDeg}`);
            const observationTimestamp = vessel.navigation &&
              vessel.navigation.position && vessel.navigation.position.timestamp
              ? vessel.navigation.position.timestamp
              : null;
            handleSentence(sentence, observationTimestamp);
            aisVesselState[mmsi] = { lastSent: now };
          }
        } catch (e) { /* vessels API not available yet */ }
      }, Math.max(aisInterval, 10000));
      deltaUnsubscribes.push(() => clearInterval(aisCheckInterval));
    } catch (e) { app.debug(`Delta: AIS vessel subscribe failed: ${e.message}`); }

    app.debug(`Delta input started: ${Object.keys(pathMap).length + 2} paths, interval ${intervalSec}s + AIS/DSC hybrid`);
    unsubscribe = stopDeltaInput;
  }

  function stopDeltaInput() {
    for (const unsub of deltaUnsubscribes) {
      try { if (typeof unsub === 'function') unsub(); }
      catch (e) {}
    }
    deltaUnsubscribes = [];
    if (deltaInterval) { clearInterval(deltaInterval); deltaInterval = null; }
    deltaState = {};
  }

  // ── Core logging ────────────────────────────────────────────────
  function getDateString(observationTimestamp) {
    return timestampForLogFilename(observationTimestamp);
  }
  function getTimestamp(observationTimestamp) {
    const date = observationTimestamp ? new Date(observationTimestamp) : new Date();
    return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
  }
  function exType(s) { if (!s || s.length < 6) return 'UNKNOWN'; const m = s.trim().match(/^[!$]([A-Z]{2})([A-Z]{2,4})/); return m ? m[2] : 'UNKNOWN'; }
  function exFull(s) { if (!s || s.length < 6) return 'UNKNOWN'; const m = s.trim().match(/^[!$]([A-Z]{2,5})/); return m ? m[1] : 'UNKNOWN'; }

  function shouldLog(sentenceType) {
    if (config.logAllSentences) return true;
    if (config[`log_${sentenceType}`] === true) return true;
    if (config.logUnknownSentences && !(sentenceType in SENTENCE_TYPES)) return true;
    return false;
  }

  function extractMMSI(sentence) {
    try {
      const fields = sentence.split(',');
      if (fields.length < 7) return null;
      const fragNum = parseInt(fields[2], 10); if (fragNum !== 1) return null;
      const payload = fields[5]; if (!payload || payload.length < 7) return null;
      const bits = [];
      for (let i = 0; i < Math.min(payload.length, 7); i++) {
        let c = payload.charCodeAt(i) - 48; if (c > 40) c -= 8;
        for (let b = 5; b >= 0; b--) bits.push((c >> b) & 1);
      }
      if (bits.length < 38) return null;
      let mmsi = 0; for (let i = 8; i < 38; i++) mmsi = mmsi * 2 + bits[i];
      return mmsi > 0 ? String(mmsi) : null;
    } catch (e) { return null; }
  }

  function isThrottled(sentence, sentenceType) {
    const now = Date.now();
    if (sentenceType === 'VDM') {
      const interval = (config.aisThrottleSec || 0) * 1000;
      if (interval <= 0) return false;
      const mmsi = extractMMSI(sentence); if (!mmsi) return false;
      const last = aisLastSeen[mmsi] || 0;
      if (now - last < interval) { throttledCount++; return true; }
      aisLastSeen[mmsi] = now; return false;
    }
    if (config.gpsDedupRMC) {
      if (sentenceType === 'RMC') { hasRMC = true; return false; }
      if ((sentenceType === 'GGA' || sentenceType === 'GLL') && hasRMC) { dedupCount++; return true; }
      if (sentenceType === 'VDO' && hasRMC) {
        const sec = config.vdoHeartbeatSec !== undefined ? config.vdoHeartbeatSec : 180;
        if (sec <= 0) { dedupCount++; return true; }
        if (now - vdoLastSeen < sec * 1000) { dedupCount++; return true; }
        vdoLastSeen = now; return false;
      }
    }
    return false;
  }

  /**
   * Build stats cache for a completed log file in the background.
   * Called after a log file is closed (day rotation or plugin stop).
   * Uses parseLogFileAsync so the event loop stays free during parsing.
   * Silently skips if cache already exists and is newer than the log file.
   */
  function buildStatsCacheInBackground(logFn) {
    const resolved = resolveLog(logFn);
    if (!resolved) return;
    const fp = resolved.path;
    // Skip if cache already fresh (newer than the log, current schema)
    if (diskStatsFresh(fp)) return;

    // Use setImmediate so the log-close path returns first
    setImmediate(() => {
      app.debug(`Building stats cache for ${logFn}…`);
      parseLogFileAsync(fp, config, t, cacheParseOpts()).then(data => {
        try {
          const json = writeDiskStats(fp, data);
          // Also warm the in-memory cache
          const memKey = `${fp}:${fs.statSync(fp).mtimeMs}`;
          statsCache[memKey] = { data, time: Date.now() };
          app.debug(`Stats cache built for ${logFn} (${(json.length/1024).toFixed(0)}KB)`);
        } catch (e) { app.debug(`Stats cache write error for ${logFn}: ${e.message}`); }
      }).catch(e => { app.debug(`Stats cache build failed for ${logFn}: ${e.message}`); });
    });
  }

  function getWriteStream(observationTimestamp) {
    const today = getDateString(observationTimestamp); const maxBytes = (config.maxFileSizeMB || 0) * 1024 * 1024;
    let needNew = false;
    if (currentLogDate !== today) { needNew = true; currentFilePart = 0; }
    else if (maxBytes > 0 && currentFileSize >= maxBytes) { needNew = true; currentFilePart++; }
    if (needNew || !currentWriteStream) {
      if (currentWriteStream) {
        // Log file is closing — build its stats cache in the background
        const closingDate = currentLogDate;
        if (closingDate) {
          const suffix = currentFilePart > 0 ? `_part${currentFilePart}` : '';
          buildStatsCacheInBackground(`nmea0183_${closingDate}${suffix}.log`);
        }
        currentWriteStream.end(); currentWriteStream = null;
      }
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
      currentLogDate = today;
      const suffix = currentFilePart > 0 ? `_part${currentFilePart}` : '';
      const fn = `nmea0183_${today}${suffix}.log`;
      const fp = path.join(logDir, fn);
      currentFileSize = fs.existsSync(fp) ? fs.statSync(fp).size : 0;
      currentWriteStream = fs.createWriteStream(fp, { flags: 'a' });
      currentWriteStream.on('error', e => { app.error(`Log error: ${e.message}`); currentWriteStream = null; });
    }
    return currentWriteStream;
  }

  /**
   * Process a single NMEA0183 sentence: apply throttle/dedup filters,
   * write to log file with timestamp, and update sentence stats.
   * @param {string} s - Raw NMEA0183 sentence
   */
  function handleSentence(s, observationTimestamp) {
    if (!s || typeof s !== 'string') return;
    const sentenceType = exType(s); const fullId = exFull(s);
    sentenceStats[fullId] = (sentenceStats[fullId] || 0) + 1;
    if (!shouldLog(sentenceType)) return;
    if (isThrottled(s, sentenceType)) return;
    const stream = getWriteStream(observationTimestamp); if (!stream) return;
    const line = config.includeTimestamp
      ? `${getTimestamp(observationTimestamp)} ${s.trim()}\n`
      : `${s.trim()}\n`;
    stream.write(line); currentFileSize += Buffer.byteLength(line);
    lastSentenceTime = Date.now();
  }

  // ── SignalK integration: publish deltas ─────────────────────────

  /**
   * Publish an event as a SignalK notification.
   * Primary path: notifications.plugins.signalk-flemishbend-logbook.{type}
   * Legacy path: notifications.plugins.nmea0183-logger.{type}
   * This allows other SignalK plugins, webapps, and KIP to react to events.
   */
  function publishNotification(event) {
    if (!event || !event.type) return;
    try {
      const notifPaths = [
        `notifications.plugins.signalk-flemishbend-logbook.${event.type}`,
        `notifications.plugins.nmea0183-logger.${event.type}`
      ];
      const state = (event.type === 'dsc' || event.type === 'battery') ? 'alert' :
                    (event.type === 'engine') ? 'normal' : 'normal';
      for (const notifPath of notifPaths) {
        app.handleMessage(plugin.id, {
          updates: [{
            values: [{
              path: notifPath,
              value: {
                state,
                method: ['visual'],
                message: eventText(event, lang()) || event.type,
                timestamp: event.time || new Date().toISOString()
              }
            }]
          }]
        });
      }
    } catch (e) { app.debug(`Notification publish failed: ${e.message}`); }
  }

  /**
   * Publish trip statistics to the SignalK data model.
   * Updated periodically (every status interval).
   * Paths: navigation.trip.log (distance), propulsion.0.runTime (engine hours)
   */
  let lastTripPublish = 0;
  function publishTripStats() {
    const now = Date.now();
    if (now - lastTripPublish < 60000) return; // max once per minute
    lastTripPublish = now;
    try {
      const todayFn = 'nmea0183_' + getDateString() + '.log';
      const resolved = resolveLog(todayFn);
      if (!resolved) return;
      // Parsed asynchronously: today's log can be tens of MB, and this runs every minute.
      getCachedStatsAsync(resolved.path).then(st => {
        if (!st) return;
        const values = [];
        if (st.totalDistanceNm > 0) {
          values.push({ path: 'navigation.trip.log', value: st.totalDistanceNm * 1852 }); // meters
        }
        if (st.engineHours > 0) {
          values.push({ path: 'propulsion.0.runTime', value: st.engineHours * 3600 }); // seconds
        }
        if (st.checksumFails > 0) {
          values.push({ path: 'sensors.nmea0183.checksumErrors', value: st.checksumFails });
        }
        if (values.length) {
          app.handleMessage(plugin.id, { updates: [{ values }] });
        }
      }).catch(e => app.debug(`Trip stats publish failed: ${e.message}`));
    } catch (e) { app.debug(`Trip stats publish failed: ${e.message}`); }
  }

  function updateStatus() {
    const e = Object.entries(sentenceStats).sort((a, b) => b[1] - a[1]);
    const mode = config.inputSource === 'signalk' ? 'SK' : '0183';
    if (!e.length) { app.setPluginStatus(`[${mode}] Listening...`); return; }
    const port = publicServer && publicServer.address() ? publicServer.address().port : '?';
    const sizeMB = (currentFileSize / 1048576).toFixed(1);
    const thr = throttledCount > 0 ? ` | thr:${throttledCount}` : '';
    const dup = dedupCount > 0 ? ` | dup:${dedupCount}` : '';
    const paths = config.inputSource === 'signalk' ? ` | ${Object.keys(deltaState).length} paths` : '';
    app.setPluginStatus(
      `[${mode}] :${port} | ${currentLogDate}${currentFilePart > 0 ? ' p' + currentFilePart : ''} ${sizeMB}MB${thr}${dup}${paths} | ` +
      e.slice(0, 8).map(([t, c]) => `${t}:${c}`).join(' ')
    );
    // Periodically publish trip stats to SignalK data model
    publishTripStats();
  }

  function validFn(fn) { fn = path.basename(fn); return (fn.startsWith('nmea0183_') && (fn.endsWith('.log') || fn.endsWith('.log.gz'))) ? fn : null; }

  /** Resolve log file path: checks .log first, then .log.gz. Returns {path, gz} or null. */
  function resolveLog(fn) {
    const base = fn.endsWith('.gz') ? fn.slice(0, -3) : fn;
    const fp = path.join(logDir, base);
    if (fs.existsSync(fp)) return { path: fp, gz: false, name: base };
    const gzp = fp + '.gz';
    if (fs.existsSync(gzp)) return { path: gzp, gz: true, name: base };
    return null;
  }

  /** Read log file content, transparently decompressing .gz files. */
  function readLogContent(fp) {
    if (fp.endsWith('.gz')) {
      return zlib.gunzipSync(fs.readFileSync(fp)).toString('utf8');
    }
    return fs.readFileSync(fp, 'utf8');
  }

  /** Compress old log files (older than N days). */
  function compressOldLogs() {
    const days = config.compressAfterDays || 7;
    if (days <= 0) return;
    const cutoff = Date.now() - days * 86400000;
    if (!logDir || !fs.existsSync(logDir)) return;
    const files = fs.readdirSync(logDir).filter(f => f.startsWith('nmea0183_') && f.endsWith('.log'));
    for (const fn of files) {
      // Don't compress today's active log
      if (currentLogDate && fn.includes(currentLogDate)) continue;
      const fp = path.join(logDir, fn);
      try {
        const stat = fs.statSync(fp);
        if (stat.mtime.getTime() < cutoff) {
          const content = fs.readFileSync(fp);
          fs.writeFileSync(fp + '.gz', zlib.gzipSync(content));
          fs.unlinkSync(fp);
          app.debug(`Compressed: ${fn} (${(stat.size/1048576).toFixed(1)}MB → ${(fs.statSync(fp+'.gz').size/1048576).toFixed(1)}MB)`);
        }
      } catch (e) { app.error(`Compress error ${fn}: ${e.message}`); }
    }
    // Auto-empty trash
    const trashDays = config.autoTrashDays !== undefined ? config.autoTrashDays : 30;
    if (trashDays > 0) {
      const trashCutoff = Date.now() - trashDays * 86400000;
      const trashFiles = fs.readdirSync(logDir).filter(f => f.endsWith('.del'));
      for (const fn of trashFiles) {
        try {
          const stat = fs.statSync(path.join(logDir, fn));
          if (stat.mtime.getTime() < trashCutoff) {
            fs.unlinkSync(path.join(logDir, fn));
            app.debug(`Auto-trash removed: ${fn}`);
          }
        } catch (e) { app.debug(`Auto-trash error ${fn}: ${e.message}`); }
      }
    }
  }

  let cleanupInterval = null;
  let compressInterval = null;
  function cleanupThrottleMap() {
    const now = Date.now();
    const maxAge = Math.max((config.aisThrottleSec || 30) * 1000 * 10, 300000);
    for (const mmsi of Object.keys(aisLastSeen)) { if (now - aisLastSeen[mmsi] > maxAge) delete aisLastSeen[mmsi]; }
  }

  // ── Engine ON/OFF pairing ────────────────────────────────────────
  // One implementation for all three callers (season totals, per-log stats,
  // clean-export filtering). Walks a time-sorted event list and pairs each
  // 'on' with the next 'off'.
  //
  // Duration per period prefers the hour-meter delta when both sides carry an
  // engineHours reading, and falls back to wall-clock time otherwise.
  // Periods longer than maxHours are treated as a missed 'off' and dropped.
  //
  // Also accepts legacy events that have no engineState field, by matching
  // start/stop words in detail/note (opts.allowLegacyText).
  //
  // Returns { periods: [{start, end, hours}], totalHours, openSince }
  // openSince is set when the last 'on' had no matching 'off'.
  function pairEngineEvents(events, opts) {
    opts = opts || {};
    const maxHours = opts.maxHours !== undefined ? opts.maxHours : 24;
    const allowLegacyText = !!opts.allowLegacyText;
    const motorRe = /motor|engine/i;
    const startRe = /start|aan|on|gestart/i;
    const stopRe  = /stop|uit|off|gestopt/i;

    const sorted = events.slice().sort((a, b) => (a.time || '').localeCompare(b.time || ''));
    const periods = [];
    let totalHours = 0;
    let lastOn = null;

    for (const ev of sorted) {
      let state = ev.engineState;

      if (!state && allowLegacyText) {
        const isEng = ev.type === 'engine' ||
          motorRe.test(ev.detail || '') || motorRe.test(ev.note || '');
        if (!isEng) continue;
        const txt = (ev.detail || '') + ' ' + (ev.note || '');
        if (startRe.test(txt)) state = 'on';
        else if (stopRe.test(txt)) state = 'off';
        else continue;
      }
      if (!state || !ev.time) continue;

      if (state === 'on') { lastOn = ev; continue; }
      if (state !== 'off' || !lastOn) continue;

      let hours = null;
      const haveBothReadings = ev.engineHours !== undefined && lastOn.engineHours !== undefined;
      if (haveBothReadings) {
        const diff = ev.engineHours - lastOn.engineHours;
        // A user-entered meter reading on BOTH ends is authoritative — even
        // when the diff comes out zero or negative, which happens when the
        // "on" side still held an unverified auto-suggested value (e.g. the
        // running total at the time) and the user later types in the real,
        // lower number they actually read off the meter once they stopped.
        // Previously a non-positive diff fell through to a wall-clock-time
        // estimate instead, which silently added hours back on top of the
        // very reading the user had just corrected downward — exactly the
        // "hoogste in plaats van laatste" bug. Clamp instead of discarding:
        // a non-positive diff means this session measured as contributing
        // ~0 additional hours, not "unknown, guess from the clock".
        hours = diff < maxHours ? Math.max(0, diff) : null;
      }
      if (hours === null && !haveBothReadings && lastOn.time) {
        // Only fall back to a wall-clock estimate when we have NO manually
        // entered meter reading at all on one or both ends of the session.
        const dt = (new Date(ev.time).getTime() - new Date(lastOn.time).getTime()) / 3600000;
        if (dt > 0 && dt < maxHours) hours = dt;
      }
      if (hours !== null) {
        periods.push({ start: lastOn.time, end: ev.time, hours });
        totalHours += hours;
      }
      lastOn = null;
    }

    return { periods, totalHours, openSince: lastOn ? lastOn.time : null };
  }

  // ── Polar-performance plugin bridge ────────────────────────────────
  // Originally called signalk-polar-performance's HTTP API, but routes
  // registered via registerWithRouter sit behind SignalK's security layer
  // and return 401 for an unauthenticated server-to-server call — there is
  // no supported way for one plugin to carry another plugin's session/token.
  // signalk-polar-performance persists each sail combo as its own JSON file
  // on disk (see its README: "Polar data is stored in
  // ~/.signalk/plugin-config-data/signalk-polar-performance/"), in exactly
  // the shape its HTTP API would have returned — so reading that directly
  // sidesteps the auth wall entirely and needs no port/token at all.
  //
  // This is a soft dependency: if that plugin isn't installed, callers get
  // a specific failure reason and the UI simply shows why — never a hard
  // error, since most users of this plugin won't have it.
  let _polarCache = null; // { time, dir, combos: [...] }
  const POLAR_CACHE_TTL = 5 * 60 * 1000; // 5 min — polar data changes slowly

  /** Sibling data directory of signalk-polar-performance, derived the same
   *  way this plugin's own logDir default is derived — both plugins' data
   *  lives under .../plugin-config-data/<plugin-id>/. */
  function getPolarDataDir() {
    // app.getDataDirPath() → .../plugin-config-data/signalk-nmea0183-logger
    const ownDir = app.getDataDirPath();
    return path.join(path.dirname(ownDir), 'signalk-polar-performance');
  }

  /**
   * List available sail combos by reading the polar plugin's data
   * directory directly. Each combo is one <id>.json file (id has '_' where
   * the combo id has '+', matching signalk-polar-performance's own naming —
   * see its getPolarTable()/ids mapping).
   */
  async function listPolarCombos() {
    const dir = getPolarDataDir();
    if (_polarCache && _polarCache.dir === dir && (Date.now() - _polarCache.time) < POLAR_CACHE_TTL) {
      return _polarCache.combos;
    }
    if (!fs.existsSync(dir)) { app.debug(`polarperf: data directory not found: ${dir}`); return null; }
    let files;
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && !f.includes('_backup')); }
    catch (e) { app.debug(`polarperf: cannot read ${dir}: ${e.message}`); return null; }
    if (!files.length) { app.debug(`polarperf: ${dir} exists but has no combo files`); return []; }

    const combos = [];
    for (const f of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        combos.push({
          id: f.replace('.json', '').replace(/_/g, '+'),
          file: f,
          label: data.label || f,
          lastSave: data.lastSave || null,
          twaValues: data.twaValues, twsValues: data.twsValues,
          table: data.table, avgTable: data.avgTable, maxTable: data.maxTable
        });
      } catch (e) { app.debug(`polarperf: failed to parse ${f}: ${e.message}`); }
    }
    _polarCache = { time: Date.now(), dir, combos };
    return combos;
  }

  /**
   * Bilinear-interpolate the target boat speed for a given TWA/TWS from a
   * polar table's 'table' grid (the B/base/target column — see prior manual
   * analysis: 'table' is the aspirational target, not necessarily what's
   * ever been achieved, which is exactly what makes % achieved meaningful).
   */
  function interpPolarTable(table, twaValues, twsValues, twaIn, twsIn) {
    const twa = Math.min(Math.max(Math.abs(twaIn), twaValues[0]), twaValues[twaValues.length - 1]);
    const tws = Math.min(Math.max(twsIn, twsValues[0]), twsValues[twsValues.length - 1]);
    let ta1 = twaValues[0], ta2 = twaValues[twaValues.length - 1];
    for (let i = 0; i < twaValues.length - 1; i++) {
      if (twa >= twaValues[i] && twa <= twaValues[i + 1]) { ta1 = twaValues[i]; ta2 = twaValues[i + 1]; break; }
    }
    let ts1 = twsValues[0], ts2 = twsValues[twsValues.length - 1];
    for (let i = 0; i < twsValues.length - 1; i++) {
      if (tws >= twsValues[i] && tws <= twsValues[i + 1]) { ts1 = twsValues[i]; ts2 = twsValues[i + 1]; break; }
    }
    const get = (a, s) => (table[a] && typeof table[a][s] === 'number') ? table[a][s] : null;
    const v11 = get(ta1, ts1), v12 = get(ta1, ts2), v21 = get(ta2, ts1), v22 = get(ta2, ts2);
    const vals = [v11, v12, v21, v22].filter(v => v !== null);
    if (!vals.length) return null;
    if (v11 === null || v12 === null || v21 === null || v22 === null) {
      return vals.reduce((a, b) => a + b, 0) / vals.length; // fall back to available corners
    }
    const tw = ts1 === ts2 ? 0 : (tws - ts1) / (ts2 - ts1);
    const ta = ta1 === ta2 ? 0 : (twa - ta1) / (ta2 - ta1);
    return v11 * (1 - tw) * (1 - ta) + v12 * tw * (1 - ta) + v21 * (1 - tw) * ta + v22 * tw * ta;
  }

  /**
   * Compute % of polar target achieved for a log, using its (already
   * downsampled) twsSeries/twaSeries/sogSeries matched by nearest timestamp.
   *
   * Engine-on periods are excluded from the comparison entirely: a polar
   * table represents sailing performance, so any moment the engine was
   * running (auto-detected from RPM, or manually logged on/off events) is
   * not a valid sample — motoring speed has nothing to do with how well the
   * boat sails. A log that was motored the whole way naturally ends up with
   * zero usable samples and reports insufficient_overlap, exactly as if
   * there were no sailing in it at all, which is correct.
   *
   * Returns { ok:false, reason } on any failure, with a distinct reason per
   * failure mode — the single combined "not found or not enough data"
   * message this replaced made it impossible to tell which of four very
   * different problems (plugin unreachable / no active sail combo / empty
   * polar table / genuinely too little overlapping sailing data) had
   * actually occurred, both for users and for debugging reports.
   * Also logs each decision point via app.debug('polarperf:...') so the
   * SignalK Server Log (Server → Server Log in the admin UI) shows exactly
   * where it stopped.
   */
  async function computePolarPerformance(stats, comboName, logFn) {
    const dir = getPolarDataDir();
    const combos = await listPolarCombos();
    if (combos === null) {
      app.debug(`polarperf: signalk-polar-performance data directory not found (${dir}) — plugin likely not installed`);
      return { ok: false, reason: 'plugin_unreachable', dir };
    }
    if (!combos.length) {
      app.debug(`polarperf: ${dir} exists but has no sail combos configured yet`);
      return { ok: false, reason: 'no_combos' };
    }
    // No reliable file-based way to know which combo signalk-polar-performance
    // currently has "active" (that's derived at runtime from its own wardrobe
    // config, not persisted separately) — so prefer an explicitly requested
    // combo, falling back to whichever combo file was saved most recently,
    // which in practice is the one that's actually been sailed with lately.
    let useCombo;
    if (comboName && combos.some(c => c.id === comboName)) {
      useCombo = combos.find(c => c.id === comboName);
    } else {
      useCombo = combos.slice().sort((a, b) => (b.lastSave || '').localeCompare(a.lastSave || ''))[0];
    }
    if (!useCombo) {
      app.debug(`polarperf: no usable combo (requested="${comboName}", available=[${combos.map(c => c.id).join(',')}])`);
      return { ok: false, reason: 'no_active_combo', available: combos.map(c => c.id) };
    }
    const table = useCombo;
    if (!table.table || !table.twaValues || !table.twsValues) {
      app.debug(`polarperf: combo file "${table.file}" has no usable table data`);
      return { ok: false, reason: 'empty_table', comboName: useCombo.id };
    }
    // Check whether the table actually has ANY populated (non-null) cells —
    // a freshly-created sail combo with zero sailing hours logged into it
    // passes the shape check above but every cell is still null.
    const hasAnyCell = table.twaValues.some(a => table.table[a] &&
      table.twsValues.some(s => typeof table.table[a][s] === 'number'));
    if (!hasAnyCell) {
      app.debug(`polarperf: polar table "${useCombo.id}" exists but every cell is empty (no data collected into it yet)`);
      return { ok: false, reason: 'table_all_empty', comboName: useCombo.id };
    }

    const tws = stats.twsSeries || [];
    const twa = stats.twaSeries || [];
    const sog = stats.sogSeries || stats.stwSeries || [];
    if (!tws.length || !twa.length || !sog.length) {
      app.debug(`polarperf: this log has no usable wind/speed series (tws=${tws.length}, twa=${twa.length}, sog=${sog.length})`);
      return { ok: false, reason: 'no_log_wind_data' };
    }

    const nearest = (arr, tMs) => {
      let best = null, bestDt = Infinity;
      for (const p of arr) {
        const dt = Math.abs(new Date(p.t).getTime() - tMs);
        if (dt < bestDt) { bestDt = dt; best = p.v; }
      }
      return bestDt < 120000 ? best : null; // within 2 min
    };

    // ── Engine-on periods to exclude ────────────────────────────────────
    // Combines auto-detected periods (stats.enginePeriods, from RPM) with
    // manually-logged on/off events for this specific log file, since either
    // source alone can miss periods the other caught.
    const enginePeriods = (stats.enginePeriods || []).map(p => ({
      startMs: new Date(p.start).getTime(), endMs: new Date(p.end).getTime()
    }));
    if (logFn) {
      try {
        const ef = readEventsFile(logFn);
        const manualPaired = pairEngineEvents(ef.manualEvents || [], { maxHours: 24 });
        for (const pd of manualPaired.periods) {
          enginePeriods.push({ startMs: new Date(pd.start).getTime(), endMs: new Date(pd.end).getTime() });
        }
        if (manualPaired.openSince) {
          // Engine was started but never logged off within this log — treat
          // as running through to the end rather than silently including
          // those samples as if under sail.
          enginePeriods.push({ startMs: new Date(manualPaired.openSince).getTime(), endMs: Infinity });
        }
      } catch (e) { app.debug(`polarperf: could not read manual engine events for ${logFn}: ${e.message}`); }
    }
    // Runs that began on another day (23:30 on, 01:15 off) belong to this log too.
    try { for (const w of engineWindows()) enginePeriods.push(w); } catch (e) { /* timeline unavailable */ }
    const isEngineOn = (tMs) => enginePeriods.some(p => tMs >= p.startMs && tMs <= p.endMs);

    const ratios = [];
    let outOfTwsRange = 0, noTwaOrSog = 0, noTarget = 0, engineOnSkipped = 0;
    for (const p of tws) {
      const tMs = new Date(p.t).getTime();
      if (isEngineOn(tMs)) { engineOnSkipped++; continue; }
      const twsVal = p.v;
      if (twsVal < table.twsValues[0] || twsVal > table.twsValues[table.twsValues.length - 1]) { outOfTwsRange++; continue; }
      const twaVal = nearest(twa, tMs);
      const sogVal = nearest(sog, tMs);
      if (twaVal === null || sogVal === null || sogVal < 1.0) { noTwaOrSog++; continue; }
      const target = interpPolarTable(table.table, table.twaValues, table.twsValues, twaVal, twsVal);
      if (target === null || target <= 0) { noTarget++; continue; }
      ratios.push(Math.min(2, sogVal / target)); // cap outliers at 200%
    }
    if (ratios.length < 5) {
      app.debug(`polarperf: only ${ratios.length} usable samples for combo "${useCombo.id}" ` +
        `(${tws.length} TWS points total; engineOnSkipped=${engineOnSkipped}, outOfTwsRange=${outOfTwsRange}, noTwaOrSog=${noTwaOrSog}, noTarget=${noTarget})`);
      return { ok: false, reason: 'insufficient_overlap', comboName: useCombo.id, totalPoints: tws.length, usable: ratios.length, engineOnSkipped };
    }

    const avgPct = Math.round((ratios.reduce((a, b) => a + b, 0) / ratios.length) * 100);
    app.debug(`polarperf: ${ratios.length} samples matched for combo "${useCombo.id}" → ${avgPct}%`);
    return { ok: true, comboName: useCombo.id, comboLabel: useCombo.label || useCombo.id, avgPct, samples: ratios.length };
  }

  // ── Shared JSON file reader ──────────────────────────────────────
  // Small config/state files (crew, engine, voyages, events) are read on
  // almost every request. Caching them by mtime means repeat reads cost a
  // single statSync instead of a full read + JSON.parse — noticeable on the
  // Pi's SD card, where these files are otherwise re-read dozens of times
  // per page load. Cache invalidates automatically when the file changes.
  const _jsonCache = new Map(); // path → { mtimeMs, data }

  function readJSON(fp, fallback) {
    try {
      if (!fs.existsSync(fp)) return fallback;
      const mtimeMs = fs.statSync(fp).mtimeMs;
      const hit = _jsonCache.get(fp);
      if (hit && hit.mtimeMs === mtimeMs) return hit.data;
      const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
      _jsonCache.set(fp, { mtimeMs, data });
      return data;
    } catch (e) {
      return fallback;
    }
  }

  /** Write JSON and drop the cache entry so the next read reloads it. */
  function writeJSON(fp, data, pretty) {
    fs.writeFileSync(fp, JSON.stringify(data, pretty ? null : undefined, pretty ? 2 : undefined));
    _jsonCache.delete(fp);
  }

  // ── Crew data helpers ────────────────────────────────────────────
  function crewPath() { return path.join(logDir, 'crew.json'); }
  function readCrew() {
    return readJSON(crewPath(), { members: [] });
  }
  function writeCrew(data) {
    writeJSON(crewPath(), data, true);
  }

  // ── Harbors database ─────────────────────────────────────────────
  // Used by auto-detection of arrival/departure events.
  // User can override with their own harbors.json in logDir.
  // Format: [{name, lat, lon, spot?, radiusM?}, ...]
  // A place can have several points: give each its own entry with the same name and a `spot`
  // (the marina or quay), shown as "IJmuiden – Seaport Marina". radiusM defaults to 400 m.
  const DEFAULT_HARBORS = [
    // Nederland
    { name: 'Durgerdam', lat: 52.3782, lon: 4.9931 },
    { name: 'Den Helder', lat: 52.9645, lon: 4.7600 },
    { name: 'Den Helder', spot: 'Marina', lat: 52.960843, lon: 4.783462 },
    { name: 'Den Oever', lat: 52.9343, lon: 5.0356 },
    { name: 'Oudeschild (Texel)', lat: 53.0376, lon: 4.8520 },
    { name: 'Vlieland', lat: 53.2965, lon: 5.0900 },
    { name: 'West-Terschelling', lat: 53.3540, lon: 5.2200 },
    { name: 'Harlingen', lat: 53.1748, lon: 5.4153 },
    { name: 'Lauwersoog', lat: 53.4080, lon: 6.2050 },
    { name: 'Delfzijl', lat: 53.3300, lon: 6.9300 },
    { name: 'IJmuiden', lat: 52.4630, lon: 4.5750 },
    { name: 'IJmuiden', spot: 'Seaport Marina', lat: 52.458904, lon: 4.561444 },
    { name: 'Scheveningen', lat: 52.1010, lon: 4.2620 },
    { name: 'Hoek van Holland', lat: 51.9785, lon: 4.1230 },
    { name: 'Stellendam', lat: 51.8230, lon: 4.0420 },
    { name: 'Vlissingen', lat: 51.4416, lon: 3.5870 },
    { name: 'Breskens', lat: 51.4040, lon: 3.5570 },
    { name: 'Enkhuizen', lat: 52.7050, lon: 5.2950 },
    { name: 'Hoorn', lat: 52.6450, lon: 5.0610 },
    { name: 'Volendam', lat: 52.4970, lon: 5.0750 },
    { name: 'Marken', lat: 52.4575, lon: 5.0996 },
    { name: 'Edam', spot: 'voor de Zeesluis', lat: 52.517228, lon: 5.072281 },
    { name: 'Monnickendam', lat: 52.4570, lon: 5.0420 },
    { name: 'Muiden', lat: 52.3340, lon: 5.0710 },
    { name: 'Lelystad', lat: 52.5180, lon: 5.4470 },
    { name: 'Stavoren', lat: 52.8835, lon: 5.3635 },
    { name: 'Hindeloopen', lat: 52.9420, lon: 5.4120 },
    { name: 'Workum', lat: 52.9810, lon: 5.4360 },
    { name: 'Makkum', lat: 53.0670, lon: 5.4000 },
    { name: 'Medemblik', lat: 52.7720, lon: 5.1080 },
    { name: 'Andijk', lat: 52.7460, lon: 5.1730 },
    { name: 'Schellinkhout', lat: 52.6620, lon: 5.1180 },
    // België
    { name: 'Nieuwpoort', lat: 51.1545, lon: 2.7350 },
    { name: 'Oostende', lat: 51.2330, lon: 2.9300 },
    { name: 'Zeebrugge', lat: 51.3380, lon: 3.2070 },
    // Duitsland (Noordzeekust)
    { name: 'Borkum', lat: 53.5640, lon: 6.7480 },
    { name: 'Norderney', lat: 53.7060, lon: 7.1640 },
    { name: 'Helgoland', lat: 54.1750, lon: 7.8970 },
    { name: 'Cuxhaven', lat: 53.8720, lon: 8.7060 },
    // United Kingdom (East coast)
    { name: 'Lowestoft', lat: 52.4720, lon: 1.7530 },
    { name: 'Harwich', lat: 51.9420, lon: 1.2810 },
    { name: 'Dover', lat: 51.1240, lon: 1.3260 }
  ];

  function harborsPath() { return path.join(logDir, 'harbors.json'); }
  function readHarbors() {
    const fp = harborsPath();
    if (fs.existsSync(fp)) {
      try {
        const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (Array.isArray(data)) return data;
        if (Array.isArray(data.harbors)) return data.harbors;
      } catch (e) { app.debug(`Harbors read failed: ${e.message}`); }
    }
    return DEFAULT_HARBORS;
  }

  // ── Named places ───────────────────────────────────────────────────
  // A stationary stretch (anchored, moored, lying still) is named after the place it is in.
  // Names are resolved when stats are served, not when logs are parsed, so naming a place
  // takes effect everywhere at once and needs no cache rebuild.
  //   1. places.json, kept by the user (tap an event in the app): own radius, default 150 m
  //   2. harbors.json / the built-in harbour list: 400 m
  // The first time at a new place nothing is asked: it simply stays unnamed until a name is given.
  const PLACE_DEFAULT_RADIUS_M = 150, HARBOR_PLACE_RADIUS_M = 400;
  let _placesCache = { mtime: -1, list: [] };
  function placesPath() { return path.join(logDir, 'places.json'); }
  function readPlaces() {
    let mt = 0;
    try { mt = fs.statSync(placesPath()).mtime.getTime(); } catch (e) { return []; }
    if (_placesCache.mtime === mt) return _placesCache.list;
    let list = [];
    try {
      const j = JSON.parse(fs.readFileSync(placesPath(), 'utf8'));
      list = (j && Array.isArray(j.places) ? j.places : []).filter(p => p && p.name && isFinite(p.lat) && isFinite(p.lon));
    } catch (e) { app.debug(`places.json read failed: ${e.message}`); }
    _placesCache = { mtime: mt, list };
    return list;
  }
  function writePlaces(list) {
    writeJSON(placesPath(), { places: list }, true);
    _placesCache = { mtime: -1, list: [] };
  }
  function distM(lat1, lon1, lat2, lon2) {
    const R = 6371000, toR = Math.PI / 180;
    const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  /** { name, id?, auto } for a position, or null. A user's own place beats the harbour list. */
  function resolvePlace(lat, lon) {
    let best = null, bestD = Infinity;
    for (const p of readPlaces()) {
      const d = distM(lat, lon, p.lat, p.lon);
      if (d <= (p.radiusM || PLACE_DEFAULT_RADIUS_M) && d < bestD) { best = { name: p.name, id: p.id, auto: false }; bestD = d; }
    }
    if (best) return best;
    for (const h of readHarbors()) {
      const d = distM(lat, lon, h.lat, h.lon);
      if (d <= (h.radiusM || HARBOR_PLACE_RADIUS_M) && d < bestD) { best = { name: h.spot ? `${h.name} – ${h.spot}` : h.name, auto: true }; bestD = d; }
    }
    return best;
  }
  const PLACE_START_KEYS = ['anchorDropped', 'mooredStart', 'stationaryStart'];
  function annotatePlaces(st) {
    const agg = {};
    for (const ev of (st.events || [])) {
      if (ev.type !== 'anchor' || !PLACE_START_KEYS.includes(ev.detailKey) || ev.lat == null || ev.lon == null) continue;
      const pl = resolvePlace(ev.lat, ev.lon);
      if (!pl) continue;
      ev.place = pl.name;
      if (pl.id) ev.placeId = pl.id;
      if (pl.auto) ev.placeAuto = true;
      const key = pl.name + '|' + (ev.anchorKind || 'anchor');
      if (!agg[key]) agg[key] = { name: pl.name, kind: ev.anchorKind || 'anchor', hours: 0 };
      agg[key].hours += (ev.detailArgs && ev.detailArgs[0]) || 0;
    }
    const list = Object.values(agg);
    if (list.length) st.stillPlaces = list.map(x => ({ name: x.name, kind: x.kind, hours: Math.round(x.hours * 10) / 10 }));
    else delete st.stillPlaces;
  }

  /**
   * A stop at the very end of a log, in a known harbour or named place, counts as moored there
   * even when it is shorter than the 30 minutes the detector wants: the log ends because the
   * trip does. Done here, at read time, because only now are the places known.
   * Caches written before the parser kept `endStill` get it worked out from the stored track.
   */
  function deriveEndStill(track) {
    if (!Array.isArray(track) || track.length < 2) return null;
    const last = track[track.length - 1];
    if (!last || !last.time) return null;
    let first = null;
    for (let i = track.length - 1; i >= 0; i--) {
      const pt = track[i];
      if (!pt.time) continue;
      const low = (pt.sog === null || pt.sog === undefined || pt.sog < 0.5);
      if (!low || distM(pt.lat, pt.lon, last.lat, last.lon) > 50) break;
      first = pt;
    }
    if (!first) return null;
    const ms = new Date(last.time).getTime() - new Date(first.time).getTime();
    return ms >= 5 * 60000 ? { time: first.time, lat: last.lat, lon: last.lon, hours: Math.round(ms / 3600000 * 100) / 100 } : null;
  }
  function addEndStopEvent(st) {
    if (!st || !Array.isArray(st.events)) return;
    const es = st.endStill !== undefined ? st.endStill : deriveEndStill(st.track);
    if (!es || es.hours >= 0.5) return;                       // 30+ minutes: the detector already made an event
    const from = new Date(es.time).getTime() - 60000;
    if (st.events.some(e => e.type === 'anchor' && e.time && new Date(e.time).getTime() >= from)) return;
    if (!resolvePlace(es.lat, es.lon)) return;                // unknown spot: just a stop, not an arrival
    st.events.push({
      type: 'anchor', anchorKind: 'moored', time: es.time, lat: es.lat, lon: es.lon,
      detailKey: 'mooredStart', detailArgs: [Math.round(es.hours * 10) / 10 || 0.1],
      detail: tr('en', 'mooredStart', Math.round(es.hours * 10) / 10 || 0.1),
      endOfLog: true
    });
    st.events.sort((a, b) => (a.time || '').localeCompare(b.time || ''));
  }

  // ── Report generator ───────────────────────────────────────────
  /**
   * Generate a markdown day report from parsed log stats.
   * Includes: summary, conditions (wind/depth), engine/fuel segments, events, active crew, notes.
   * @param {object} stats - Parsed log stats from getCachedStats()
   * @param {object} eng - Engine data from readEngine()
   * @returns {string} Markdown formatted report
   */
  function generateDayReport(stats, eng, lng) {
    const t = (key, ...args) => tr(lng || lang(), key, ...args);
    const fn = stats.filename || '';
    const date = fn.replace('nmea0183_', '').replace('.log', '');
    const lines = [];
    lines.push(`# ${appTitle()} — ${date}`);
    lines.push('');

    // Summary
    lines.push(`## ${t('reportSummary')}`);
    if (stats.startTime && stats.endTime) {
      const s = new Date(stats.startTime), e = new Date(stats.endTime);
      lines.push(`${t('duration')}: ${stats.durationHours ? fmtNum(lng || lang(), stats.durationHours, 1) + 'h' : '—'} (${s.toISOString().substring(11, 16)} – ${e.toISOString().substring(11, 16)} UTC)`);
    }
    if (stats.totalDistanceNm) lines.push(`${t('distance')}: ${fmtNum(lng || lang(), stats.totalDistanceNm)} nm`);
    if (stats.sogAvgKn) lines.push(`${t('sogAvg')}: ${fmtNum(lng || lang(), stats.sogAvgKn)} kn (max ${fmtNum(lng || lang(), stats.sogMaxKn)} kn)`);
    lines.push('');

    // Conditions
    if (stats.twsAvgKn || stats.depthMinM) {
      lines.push(`## ${t('reportConditions')}`);
      if (stats.twsAvgKn) lines.push(`${t('wind')}: ${t('average')} ${fmtNum(lng || lang(), stats.twsAvgKn)} kn, max ${fmtNum(lng || lang(), stats.twsMaxKn)} kn`);
      if (stats.depthMinM !== null) lines.push(`${t('depth')}: ${stats.depthMinM}–${stats.depthMaxM} m (${t('depthAvg')} ${stats.depthAvgM} m)`);
      if (stats.shallowest) lines.push(`${t('shallowest')}: ${stats.shallowest.depth} m`);
      lines.push('');
    }

    // Engine & fuel
    if (stats.engineHours > 0 || stats.fuelSegments) {
      lines.push(`## ${t('reportEngine')}`);
      lines.push(`${t('hours')}: ${stats.engineHours ? fmtNum(lng || lang(), stats.engineHours, 1) + 'h' : '—'}`);
      if (stats.fuelSegments) {
        const fs = stats.fuelSegments;
        lines.push(`${t('fuelMotorDist')}: ${fs.motorDistNm || 0} nm (${fs.motorPct || 0}%)`);
        lines.push(`${t('fuelSailDist')}: ${fs.sailDistNm || 0} nm (${100 - (fs.motorPct || 0)}%)`);
        if (fs.estimatedLiters) lines.push(`${t('fuelEstimate')}: ~${fmtNum(lng || lang(), fs.estimatedLiters, 1)} L`);
      }
      lines.push('');
    }

    // Events
    if (stats.events && stats.events.length > 0) {
      lines.push(`## ${t('reportEvents')}`);
      for (const ev of stats.events) {
        const time = ev.time ? ev.time.substring(11, 16) : '??:??';
        lines.push(`- ${time} [${ev.type}] ${eventText(ev, lng || lang())}${ev.note ? ' — ' + ev.note : ''}`);
      }
      lines.push('');
    }

    // Crew on board (per-log assignment — see crewOnBoard, not a date range)
    const crew = readCrew();
    const ef = readEventsFile(fn);
    const onBoardIds = new Set(ef.crewOnBoard || []);
    const activeCrew = crew.members.filter(m => onBoardIds.has(m.id));
    if (activeCrew.length) {
      lines.push(`## ${t('crewList')}`);
      for (const m of activeCrew) {
        lines.push(`- ${m.name} (${t('crewRole' + m.role.charAt(0).toUpperCase() + m.role.slice(1)) || m.role})${m.cert ? ' — ' + m.cert : ''}`);
      }
      lines.push('');
    }

    // Log note
    if (stats.logNote) {
      lines.push(`## ${t('logNote')}`);
      lines.push(stats.logNote);
      lines.push('');
    }

    return lines.join('\n');
  }

  // ── Manual events file helpers ──────────────────────────────────
  function eventsFilePath(logFn) {
    return path.join(logDir, logFn.replace('.log', '.events.json'));
  }
  function readEventsFile(logFn) {
    return readJSON(eventsFilePath(logFn), { manualEvents: [], notes: {} });
  }
  function writeEventsFile(logFn, data) {
    const fp = eventsFilePath(logFn);
    try {
      fs.writeFileSync(fp, JSON.stringify(data, null, 2));
      app.debug(`Events written: ${fp}`);
      // Manual engine events affect total engine hours — invalidate cache
      if (typeof invalidateEngineHoursCache === 'function') invalidateEngineHoursCache();
    } catch (e) {
      app.error(`Failed to write events file ${fp}: ${e.message}`);
      throw e;
    }
  }

  // ── Day classification: logbook day vs sensor-only day ─────────
  // A day counts in the logbook only when something was done: real movement, engine run or a
  // manual entry. Ambient sensors (temperature, humidity, fuel level, hour counter) never
  // decide it. Read from caches only, never parses; unknown (no cache yet) counts as shown.
  const DAY_MIN_MOVE_NM = 0.1;
  function dayActivity(baseFn) {
    try {
      const resolved = resolveLog(baseFn);
      if (!resolved) return null;
      if (currentLogDate && resolved.path.includes(currentLogDate)) return 'trip'; // live day
      const ef = readEventsFile(baseFn);
      if ((ef.manualEvents && ef.manualEvents.length) || ef.logNote) return 'trip';
      const st = getSummaryStats(resolved.path);
      if (!st) { queueStatsBuild(resolved.path); return null; }
      if ((st.totalDistanceNm || 0) >= DAY_MIN_MOVE_NM) return 'trip';
      if (Array.isArray(st.enginePeriods) && st.enginePeriods.length) return 'trip';
      return 'sensor';
    } catch (e) { return null; }
  }

  // Light per-file summary for the log list and calendar (cache only, never parses).
  function dayMeta(baseFn) {
    try {
      const resolved = resolveLog(baseFn);
      if (!resolved) return {};
      const st = getSummaryStats(resolved.path);
      if (!st) return {};
      return {
        start: st.startTime || null, end: st.endTime || null,
        distanceNm: st.totalDistanceNm != null ? st.totalDistanceNm : null,
        engineHours: st.engineHours != null ? st.engineHours : null,
        durationHours: st.durationHours != null ? st.durationHours : null
      };
    } catch (e) { return {}; }
  }

  // ── Voyages file helpers ────────────────────────────────────────
  function voyagesPath() { return path.join(logDir, 'voyages.json'); }
  function readVoyages() {
    return readJSON(voyagesPath(), { voyages: [] });
  }
  function writeVoyages(data) {
    writeJSON(voyagesPath(), data, true);
  }

  // ── Engine / fuel data helpers ────────────────────────────────
  function enginePath() { return path.join(logDir, 'engine.json'); }
  function readEngine() {
    return readJSON(enginePath(), null) || defaultEngine();
  }
  function defaultEngine() {
    return {
      config: { tankCapacityLiters: 0, baseHours: 0, tankSensorPath: 'tanks.fuel.0.currentLevel' },
      fuelLog: [],
      maintenance: [],
      schedule: [
        { type: 'oil', intervalHours: 200, label: 'Oil + filters' },
        { type: 'gearbox', intervalHours: 500, label: 'Gearbox oil' },
        { type: 'impeller', intervalHours: 500, label: 'Impeller' },
        { type: 'fuel_filter', intervalHours: 400, label: 'Fuel filter' },
        { type: 'air_filter', intervalHours: 300, label: 'Air filter' },
        { type: 'zincs', intervalHours: 0, intervalMonths: 12, label: 'Anodes' },
        { type: 'antifouling', intervalHours: 0, intervalMonths: 24, label: 'Antifouling' }
      ]
    };
  }
  function writeEngine(data) {
    fs.writeFileSync(enginePath(), JSON.stringify(data, null, 2));
  }

  // ── Engine timeline ──────────────────────────────────────────────
  // One timeline of every engine run: RPM-detected ("auto") and hand-logged ("manual"),
  // with the hour-meter value at each start/stop (lib/engine.js has the rules).
  //
  // Auto runs live in the per-log stats, which are far too big to read on every request,
  // so their [start,end] pairs are kept in a small index (engine-auto-runs.json). The index
  // is updated whenever a log is parsed and topped up from existing .stats.json files in the
  // background; nothing here ever parses a log.
  const ENGINE = require('./lib/engine');
  let engineAutoIndex = null;        // { 'nmea0183_2026-10-24.log': [{start,end}] }
  let _engineIndexSaveTimer = null;
  let _engineTimeline = { value: null, time: 0 };

  function engineIndexPath() { return path.join(logDir, 'engine-auto-runs.json'); }
  function loadEngineIndex() {
    if (engineAutoIndex) return engineAutoIndex;
    engineAutoIndex = {};
    try {
      const j = readJSON(engineIndexPath(), {});
      if (j && j.logs && typeof j.logs === 'object') engineAutoIndex = j.logs;
    } catch (e) { /* start empty */ }
    return engineAutoIndex;
  }
  function saveEngineIndexSoon() {
    if (_engineIndexSaveTimer) return;
    _engineIndexSaveTimer = setTimeout(() => {
      _engineIndexSaveTimer = null;
      try { writeJSON(engineIndexPath(), { version: 1, logs: engineAutoIndex }, false); }
      catch (e) { app.debug(`engine index write failed: ${e.message}`); }
    }, 5000);
  }
  /** Remember the RPM-detected runs of a parsed log (raw, unfiltered; the timeline filters). */
  function noteAutoRuns(fp, data) {
    if (!logDir || !data || !fp) return;
    const key = path.basename(fp).replace(/\.gz$/, '');
    const periods = (data.enginePeriods || []).filter(p => p && p.start && p.end && !p.manual)
      .map(p => ({ start: p.start, end: p.end }));
    const idx = loadEngineIndex();
    const before = JSON.stringify(idx[key] || []);
    if (before === JSON.stringify(periods)) return;
    if (periods.length) idx[key] = periods; else delete idx[key];
    invalidateEngineHoursCache();
    saveEngineIndexSoon();
  }
  /** Top up the index from .stats.json files that were written before the index existed. */
  let _engineFillRunning = false;
  function fillEngineIndex() {
    if (_engineFillRunning || !logDir) return;
    let files;
    try { files = fs.readdirSync(logDir).filter(f => f.endsWith('.stats.json')); } catch (e) { return; }
    const idx = loadEngineIndex();
    const todo = files.filter(f => !Object.prototype.hasOwnProperty.call(idx, f.replace('.stats.json', '.log')) &&
      !(idx.__seen && idx.__seen[f]));
    if (!todo.length) return;
    _engineFillRunning = true;
    const seen = idx.__seen || (idx.__seen = {});
    (function next() {
      const f = todo.shift();
      if (!f) { _engineFillRunning = false; invalidateEngineHoursCache(); saveEngineIndexSoon(); return; }
      try {
        const st = JSON.parse(fs.readFileSync(path.join(logDir, f), 'utf8'));
        const key = f.replace('.stats.json', '.log');
        const periods = (st.enginePeriods || []).filter(p => p && p.start && p.end && !p.manual)
          .map(p => ({ start: p.start, end: p.end }));
        if (periods.length) idx[key] = periods;
        seen[f] = 1;
      } catch (e) { /* unreadable cache: skip */ }
      setTimeout(next, 50);
    })();
  }

  /** All engine events of every day, plus readings placed on automatic events. */
  function collectEngineInputs() {
    const manualEvents = [], overrides = {};
    let evFiles = [];
    try { evFiles = fs.readdirSync(logDir).filter(f => f.endsWith('.events.json')); } catch (e) { /* none */ }
    for (const f of evFiles) {
      try {
        const ef = readJSON(path.join(logDir, f), { manualEvents: [] });
        for (const ev of (ef.manualEvents || [])) {
          if (ev.type === 'engine' && ev.engineState && ev.time) { ev._file = f.replace('.events.json', '.log'); manualEvents.push(ev); }
        }
        if (ef.engineReadings && typeof ef.engineReadings === 'object') {
          for (const k of Object.keys(ef.engineReadings)) {
            const h = parseFloat(ef.engineReadings[k]);
            if (!isNaN(h) && h >= 0) overrides[k] = h;
          }
        }
      } catch (e) { /* skip corrupt file */ }
    }
    const autoPeriods = [];
    const idx = loadEngineIndex();
    for (const key of Object.keys(idx)) {
      if (key === '__seen' || !Array.isArray(idx[key])) continue;
      for (const p of idx[key]) autoPeriods.push(p);
    }
    // Legacy engine-hours.json: verified readings from before engine events carried them.
    const legacy = [];
    try {
      const ehPath = path.join(logDir, 'engine-hours.json');
      if (fs.existsSync(ehPath)) {
        const eh = readJSON(ehPath, {});
        for (const r of (eh.readings || [])) if (r.manual && r.hours > 0 && r.time) legacy.push({ time: r.time, hours: r.hours });
      }
    } catch (e) { app.debug(`engine-hours.json read error: ${e.message}`); }
    return { manualEvents, overrides, autoPeriods, legacy };
  }

  function getEngineTimeline() {
    const now = Date.now();
    if (_engineTimeline.value && (now - _engineTimeline.time) < C.ENGINE_HOURS_TTL) return _engineTimeline.value;
    const base = (readEngine().config || {}).baseHours || 0;
    let tl;
    if (!logDir || !fs.existsSync(logDir)) {
      tl = ENGINE.buildTimeline({ manualEvents: [], autoPeriods: [], base });
    } else {
      const inp = collectEngineInputs();
      tl = ENGINE.buildTimeline(Object.assign({ base, maxHours: 48, now }, inp));
      setImmediate(fillEngineIndex);
    }
    _engineTimeline = { value: tl, time: now };
    return tl;
  }

  /**
   * Every period the engine is known (or presumed) to have run, across all days, for excluding
   * motoring from sailing statistics. An "on" without an "off" counts as running until the end of
   * its own day (for a trailing on) or until the next on, at most 24 h (for a double on).
   */
  function engineWindows() {
    const tl = getEngineTimeline();
    const w = tl.runs.map(r => ({ startMs: new Date(r.start).getTime(), endMs: new Date(r.end).getTime() }));
    for (const o of (tl.open || [])) {
      const st = new Date(o.start).getTime();
      const dayEnd = Date.UTC(new Date(st).getUTCFullYear(), new Date(st).getUTCMonth(), new Date(st).getUTCDate() + 1);
      const end = o.kind === 'doubleOn' ? Math.min(new Date(o.until).getTime(), st + 24 * 3600000) : dayEnd;
      w.push({ startMs: st, endMs: end });
    }
    return w;
  }

  /** Total engine hours as the hour meter should read now (verified reading, plus runs since). */
  function getTotalEngineHours() { return getEngineTimeline().total; }

  /** Invalidate after engine events, readings or auto-run index change. */
  function invalidateEngineHoursCache() { _engineTimeline = { value: null, time: 0 }; }

  // ── Back-up of everything typed in by hand ──────────────────────
  // Kept on the Pi (logDir/backups) and, when "backupDirectory" is set, on a USB stick as well.
  function backupExtraDirs() { return config.backupDirectory ? [config.backupDirectory] : []; }
  function backupAllDirs() { return logDir ? [path.join(logDir, 'backups')].concat(backupExtraDirs()) : []; }
  async function runAutoBackup(force) {
    if (!logDir) return null;
    const days = config.backupAutoDays !== undefined ? Number(config.backupAutoDays) : 7;
    if (!force && !(days > 0)) return null;
    if (!force) {
      const last = (await BACKUP.list(backupAllDirs())).find(r => r.kind === 'backup');
      if (last && Date.now() - new Date(last.time).getTime() < days * 86400000 - 3600000) return null;
    }
    const res = await BACKUP.save(logDir, backupExtraDirs(), PKG_VERSION);
    for (const r of res) if (!r.ok) app.error(`Back-up to ${r.dir} failed: ${r.error}`);
    return res;
  }

  // ── HTTP response helpers (consistent error handling) ──────────
  function jsonOk(res, data) { res.end(JSON.stringify(data)); }
  function jsonError(res, status, message) {
    res.writeHead(status);
    res.end(JSON.stringify({ error: message }));
  }

  /**
   * Set no-cache headers on any GET response for data that can be mutated
   * via POST elsewhere in the API (crew, engine, voyages, power, events,
   * stats). Without this, the browser (and iOS Safari in particular) may
   * serve a cached GET response for the same URL after a save, so an
   * add/edit appears to silently do nothing even though the write to disk
   * succeeded — exactly the class of bug this fixes.
   * @param {http.ServerResponse} res
   */
  function setNoCacheHeader(res) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }

  /**
   * @param {http.ServerResponse} res
   * @param {string} fn - Log filename like "nmea0183_2026-03-28.log"
   */
  function setStatsCacheHeader(res, fn) {
    setNoCacheHeader(res);
  }

  function readBody(req, maxBytes, timeoutMs) {
    return new Promise((resolve, reject) => {
      let body = '';
      const limit = maxBytes || C.MAX_BODY_SIZE;
      // Timeout: if body doesn't arrive within 10s, reject to avoid hanging requests
      const timer = setTimeout(() => { req.destroy(); reject(new Error('Body read timeout')); }, timeoutMs || 10000);
      req.on('data', c => { body += c; if (body.length > limit) { clearTimeout(timer); req.destroy(); reject(new Error('Too large')); } });
      req.on('end', () => { clearTimeout(timer); try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('Invalid JSON')); } });
      req.on('error', e => { clearTimeout(timer); reject(e); });
    });
  }

  // ── Stats cache: persistent disk + in-memory ────────────────────
  // Stats are written to .stats.json sidecar files next to each log.
  // On request: check disk cache first (survives restarts), then memory.
  // Only re-parse if log file mtime > cache file mtime.
  const statsCache = {};
  const STATS_CACHE_MAX = C.STATS_CACHE_MAX;
  let seasonCache = {}; // { year: { data, time } }
  const SEASON_CACHE_TTL = C.SEASON_CACHE_TTL; // 5 min

  // In-memory series cache — stores parsed timeseries per log file.
  // Series are expensive to compute (full async parse) but small enough
  // to keep in memory. TTL = 10 minutes; max 10 entries (LRU eviction).
  const _seriesCache = {};
  const SERIES_CACHE_TTL = 10 * 60 * 1000; // 10 min
  const SERIES_CACHE_MAX = 10;

  function getSeriesCache(fp) {
    const entry = _seriesCache[fp];
    if (!entry) return null;
    if (Date.now() - entry.time > SERIES_CACHE_TTL) { delete _seriesCache[fp]; return null; }
    entry.time = Date.now(); // refresh TTL on hit (LRU)
    return entry.data;
  }

  function setSeriesCache(fp, data) {
    const keys = Object.keys(_seriesCache);
    if (keys.length >= SERIES_CACHE_MAX) {
      // Evict oldest
      const oldest = keys.sort((a, b) => _seriesCache[a].time - _seriesCache[b].time)[0];
      delete _seriesCache[oldest];
    }
    _seriesCache[fp] = { data, time: Date.now() };
  }

  /**
   * Cached stats on disk are only trusted when written for the current stats schema
   * (lib/constants.js STATS_SCHEMA_VERSION). The parser puts schemaVersion first in the
   * JSON, so the version is read from the first bytes without parsing a 300 kB file.
   * An update that changes the stats layout therefore rebuilds caches by itself.
   */
  function diskStatsVersion(diskPath) {
    try {
      const fd = fs.openSync(diskPath, 'r');
      try {
        const buf = Buffer.alloc(64);
        const n = fs.readSync(fd, buf, 0, 64, 0);
        const m = /"schemaVersion":(\d+)/.exec(buf.toString('utf8', 0, n));
        return m ? +m[1] : 0;
      } finally { fs.closeSync(fd); }
    } catch (e) { return 0; }
  }
  /** True when a .stats.json exists, is newer than the log, and has the current schema. */
  function diskStatsFresh(fp) {
    const dp = statsCachePath(fp);
    try {
      return fs.existsSync(dp)
        && fs.statSync(dp).mtimeMs >= fs.statSync(fp).mtimeMs
        && diskStatsVersion(dp) === C.STATS_SCHEMA_VERSION;
    } catch (e) { return false; }
  }
  /** Write stats to the .stats.json sidecar (AIS tracks are too large to keep). */
  function writeDiskStats(fp, data) {
    const diskData = Object.assign({ schemaVersion: C.STATS_SCHEMA_VERSION }, data);
    delete diskData.aisVessels;
    const json = JSON.stringify(diskData);
    fs.writeFileSync(statsCachePath(fp), json);
    return json;
  }

  function statsCachePath(fp) {
    // /path/to/nmea0183_2026-03-01.log → /path/to/nmea0183_2026-03-01.stats.json
    const base = fp.endsWith('.gz') ? fp.slice(0, -3) : fp;
    return base.replace('.log', '.stats.json');
  }

  /**
   * Get parsed stats for a log file, using three-layer cache:
   * 1. Memory cache (fastest, ~1ms)
   * 2. Disk cache .stats.json (survives restarts, ~5ms)
   * 3. Full parse (slowest, 100-500ms depending on file size)
   * @param {string} fp - Full file path to log file
   * @param {object} [opts] - {fullTrack: bool, includeAIS: bool}
   * @returns {object|null} Parsed stats
   */
  function getCachedStats(fp, opts) {
    let mtime;
    try { mtime = fs.statSync(fp).mtime.getTime(); } catch (e) { return null; }
    const isFullTrack = !!(opts && opts.fullTrack);
    const isAIS = !!(opts && opts.includeAIS);
    const memKey = fp + ':' + (isFullTrack ? 'full' : 'display') + ':' + (isAIS ? 'ais' : '');

    // For the live (today's) log, throttle re-parsing — file changes constantly
    // but stats don't need to be second-perfect. Re-parse at most every 30s.
    const isLiveLog = currentLogDate && fp.includes(currentLogDate);
    const LIVE_REPARSE_THROTTLE = 30000;

    // 1. Memory cache (fastest)
    const memCached = statsCache[memKey];
    if (memCached) {
      if (memCached.mtime === mtime) {
        return cloneStats(memCached.data);
      }
      // For live log, allow stale data within throttle window
      if (isLiveLog && memCached.parsedAt && (Date.now() - memCached.parsedAt) < LIVE_REPARSE_THROTTLE) {
        return cloneStats(memCached.data);
      }
    }

    // 2. Disk cache (survives restarts) — only for default opts, only for non-live logs
    if (!isFullTrack && !isAIS && !isLiveLog) {
      const diskPath = statsCachePath(fp);
      try {
        if (fs.existsSync(diskPath)) {
          const diskMtime = fs.statSync(diskPath).mtime.getTime();
          if (diskMtime >= mtime && diskStatsVersion(diskPath) === C.STATS_SCHEMA_VERSION) {
            const data = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
            storeMemCache(memKey, mtime, data);
            return cloneStats(data);
          }
        }
      } catch (e) { /* corrupt cache, re-parse */ }
    }

    // 3. Parse fresh — inject harbors database for auto-detection
    const parseOpts = Object.assign({}, opts, { harbors: readHarbors() });
    const data = parseLogFile(fp, config, t, parseOpts);
    storeMemCache(memKey, mtime, data);

    // Write disk cache only for closed (non-live) logs
    if (!isFullTrack && !isAIS && !isLiveLog) {
      try {
        writeDiskStats(fp, data);
      } catch (e) { app.debug(`Stats cache write failed: ${e.message}`); }
    }

    return cloneStats(data);
  }

  /**
   * Async twin of getCachedStats(), used by the main HTTP handler users hit
   * when opening a log detail page. On a cache HIT this is exactly as fast
   * as the sync version (tiers 1-2 are just a statSync + small-file read,
   * never the bottleneck). The difference is entirely in the cache-MISS
   * path: instead of the synchronous parseLogFile() — which blocks the
   * whole Node event loop for the full parse duration, freezing every
   * other request the plugin is serving, on every tab, for every user,
   * until it returns — this awaits parseLogFileAsync(). A cold cache after
   * a full wipe (e.g. following a parser change) then degrades gracefully:
   * that one request takes longer, but the rest of the app stays
   * responsive instead of appearing to hang.
   */
  async function getCachedStatsAsync(fp, opts) {
    let mtime;
    try { mtime = fs.statSync(fp).mtime.getTime(); } catch (e) { return null; }
    const isFullTrack = !!(opts && opts.fullTrack);
    const isAIS = !!(opts && opts.includeAIS);
    const memKey = fp + ':' + (isFullTrack ? 'full' : 'display') + ':' + (isAIS ? 'ais' : '');
    const isLiveLog = currentLogDate && fp.includes(currentLogDate);
    const LIVE_REPARSE_THROTTLE = 30000;

    const memCached = statsCache[memKey];
    if (memCached) {
      if (memCached.mtime === mtime) return cloneStats(memCached.data);
      if (isLiveLog && memCached.parsedAt && (Date.now() - memCached.parsedAt) < LIVE_REPARSE_THROTTLE) {
        return cloneStats(memCached.data);
      }
    }

    if (!isFullTrack && !isAIS && !isLiveLog) {
      const diskPath = statsCachePath(fp);
      try {
        if (fs.existsSync(diskPath)) {
          const diskMtime = fs.statSync(diskPath).mtime.getTime();
          if (diskMtime >= mtime && diskStatsVersion(diskPath) === C.STATS_SCHEMA_VERSION) {
            const data = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
            storeMemCache(memKey, mtime, data);
            return cloneStats(data);
          }
        }
      } catch (e) { /* corrupt cache, re-parse */ }
    }

    // Cache miss — parse asynchronously so the event loop stays free for
    // every other request while this one (potentially multi-second on a
    // Pi with a cold cache) runs.
    const parseOpts = Object.assign({}, opts, { harbors: readHarbors() });
    const data = await parseLogFileAsync(fp, config, t, parseOpts);
    storeMemCache(memKey, mtime, data);
    if (!isFullTrack && !isAIS && !isLiveLog) {
      try {
        writeDiskStats(fp, data);
      } catch (e) { app.debug(`Stats cache write failed: ${e.message}`); }
    }
    return cloneStats(data);
  }

  function storeMemCache(key, mtime, data) {
    const keys = Object.keys(statsCache);
    if (keys.length >= STATS_CACHE_MAX) {
      // Remove oldest 20% when full
      const toRemove = keys.slice(0, Math.ceil(keys.length * 0.2));
      for (const k of toRemove) delete statsCache[k];
    }
    statsCache[key] = { mtime, data, parsedAt: Date.now() };
    try { noteAutoRuns(key.split(':')[0], data); } catch (e) { /* the index is a convenience */ }
  }

  function cloneStats(data) {
    return Object.assign({}, data, {
      events: data.events ? data.events.map(e => Object.assign({}, e)) : [],
      enginePeriods: data.enginePeriods ? data.enginePeriods.map(p => Object.assign({}, p)) : [],
      apSegments: data.apSegments ? data.apSegments.map(s => Object.assign({}, s)) : undefined
    });
  }

  function invalidateCache(fp) {
    for (const key of Object.keys(statsCache)) {
      if (key.startsWith(fp + ':')) delete statsCache[key];
    }
    // Remove disk cache too
    try { const dp = statsCachePath(fp); if (fs.existsSync(dp)) fs.unlinkSync(dp); } catch (e) {}
    seasonCache = {};
  }

  // ── Keeping big requests off the event loop ─────────────────────
  // This plugin runs inside the SignalK server's process. A synchronous parse of a 20-70 MB log
  // freezes every request AND SignalK itself for as long as it takes, and a request that parses
  // many logs that way freezes it for minutes. So:
  //  getSummaryStats    for views that span MANY logs (season totals, voyage detection). Never
  //                     parses, never clones. Accepts a cache written by an older stats schema:
  //                     schema changes so far only touched event text, so distance, duration and
  //                     start/end are still right. Refusing those caches would turn every update
  //                     into a re-parse of the whole archive on the very first screen.
  //  statsAreWarm +     for views of ONE log (or one voyage): parse asynchronously BEFORE the
  //  warmStats          request is handled, so the synchronous code that follows hits the cache.
  //  queueStatsBuild    build caches in the background, one at a time, with a pause between.
  function getSummaryStats(fp) {
    let mtime;
    try { mtime = fs.statSync(fp).mtime.getTime(); } catch (e) { return null; }
    const mem = statsCache[fp + ':display:'];
    if (mem && mem.mtime === mtime) return mem.data;
    try {
      const dp = statsCachePath(fp);
      if (fs.existsSync(dp) && fs.statSync(dp).mtime.getTime() >= mtime) {
        return JSON.parse(fs.readFileSync(dp, 'utf8'));
      }
    } catch (e) { /* an unreadable cache counts as missing */ }
    return null;
  }

  /** True when getCachedStats(fp, opts) would answer from memory or disk, without parsing. */
  function statsAreWarm(fp, opts) {
    let mtime;
    try { mtime = fs.statSync(fp).mtime.getTime(); } catch (e) { return true; } // gone: nothing to parse
    const isFull = !!(opts && opts.fullTrack), isAIS = !!(opts && opts.includeAIS);
    const m = statsCache[fp + ':' + (isFull ? 'full' : 'display') + ':' + (isAIS ? 'ais' : '')];
    if (m && m.mtime === mtime) return true;
    const isLive = currentLogDate && fp.includes(currentLogDate);
    if (!isFull && !isAIS && !isLive) {
      const dp = statsCachePath(fp);
      try {
        if (fs.existsSync(dp) && fs.statSync(dp).mtime.getTime() >= mtime &&
            diskStatsVersion(dp) === C.STATS_SCHEMA_VERSION) return true;
      } catch (e) { /* treat as cold */ }
    }
    return false;
  }

  /** Parse [{fp, opts}] one after the other, asynchronously, filling the caches. */
  async function warmStats(items) {
    for (const it of items) await getCachedStatsAsync(it.fp, it.opts);
  }

  /**
   * Run `retry` again once the given logs are parsed. For GET handlers whose code is
   * synchronous: they get a warm cache on the second pass. req._warmed prevents loops.
   * Returns true when the request was deferred (the caller must return).
   */
  function deferUntilWarm(req, res, items, retry) {
    if (req._warmed) return false;
    const cold = items.filter(it => !statsAreWarm(it.fp, it.opts));
    if (!cold.length) return false;
    req._warmed = true;
    warmStats(cold).then(() => retry(req, res))
      .catch(e => { try { jsonError(res, 500, e.message); } catch (x) { /* response already gone */ } });
    return true;
  }

  // Parse options used for every cache build, so a cache looks the same however it was made
  // (the on-demand path always passed the harbour database; the background builders did not).
  function cacheParseOpts() { return { harbors: readHarbors() }; }

  const _buildQueue = [], _buildQueued = new Set();
  let _building = false;
  function queueStatsBuild(fp) {
    if (_buildQueued.has(fp)) return;
    _buildQueued.add(fp); _buildQueue.push(fp);
    if (!_building) drainBuildQueue();
  }
  function drainBuildQueue() {
    const fp = _buildQueue.shift();
    if (!fp) { _building = false; return; }
    _building = true;
    const next = () => { _buildQueued.delete(fp); setTimeout(drainBuildQueue, 500); };
    if (diskStatsFresh(fp)) { next(); return; }
    parseLogFileAsync(fp, config, t, cacheParseOpts())
      .then(data => { try { writeDiskStats(fp, data); } catch (e) { app.debug(`Queued cache write failed: ${e.message}`); } next(); })
      .catch(e => { app.debug(`Queued cache build failed: ${e.message}`); next(); });
  }

  // ── Notes: how a note finds its event ──────────────────────────
  // A note is stored under "type:time:identity". Identity is the event's own text for events
  // with plain text, and "@detailKey" for automatic events, whose text is language-neutral.
  // (The web UI builds the same identity.) Notes saved before events became language-neutral
  // were keyed on the translated text of whatever language was active, so those are still
  // found, in every language we have.
  function noteKeysFor(ev) {
    const base = `${ev.type}:${ev.time}:`;
    const keys = [base + (ev.detailKey ? '@' + ev.detailKey : (ev.detail || ''))];
    if (ev.detailKey) {
      for (const code of Object.keys(LANG)) keys.push(base + trRaw(code, ev.detailKey, ...(ev.detailArgs || [])));
    } else if (ev.type === 'engine' && ev.engineState && !ev.detail) {
      // Manual engine event whose default text is no longer stored; notes made while it was.
      const k = ev.engineState === 'on' ? 'engineStarted' : 'engineStopped';
      for (const code of Object.keys(LANG)) keys.push(base + trRaw(code, k));
    }
    return keys;
  }

  // ── Engine annotation of one log's stats ───────────────────────
  // Replaces what the parser and the hand-logged events each said about the engine with
  // the single timeline: de-duplicated runs, noise removed, and an hour-meter value on
  // every engine event (estimated, or verified when a person typed it in).
  function annotateEngine(st, baseFn, ef) {
    const r2 = v => Math.round(v * 100) / 100;
    if (!st.events) st.events = [];
    const rawAuto = (st.enginePeriods || []).filter(p => !p.manual);
    // Make sure this log's own runs are in the index before the timeline is read.
    try { noteAutoRuns(path.join(logDir || '', baseFn), { enginePeriods: rawAuto }); } catch (e) { /* ignore */ }
    const tl = getEngineTimeline();

    const autoKey = new Set(tl.runs.filter(r => r.source === 'auto').map(r => r.start + '|' + r.end));
    const keptAuto = rawAuto.filter(p => autoKey.has(p.start + '|' + p.end));
    const keepTimes = new Set();
    keptAuto.forEach(p => { keepTimes.add(p.start); keepTimes.add(p.end); });
    // Automatic engine events of noise runs, or of runs a hand-logged run replaces, disappear.
    st.events = st.events.filter(e => !(e.type === 'engine' && e.detailKey && !e.manual && !keepTimes.has(e.time)));

    const manualTimes = new Set((ef.manualEvents || []).filter(e => e.type === 'engine').map(e => e.time));
    const manualHere = tl.runs.filter(r => r.source === 'manual' && (manualTimes.has(r.start) || manualTimes.has(r.end)));
    const autoHere = tl.runs.filter(r => r.source === 'auto' && keepTimes.has(r.start));
    const here = manualHere.concat(autoHere).sort((a, b) => a.start.localeCompare(b.start));

    st.enginePeriods = keptAuto.map(p => {
      const r = autoHere.find(x => x.start === p.start && x.end === p.end);
      return { start: p.start, end: p.end, duration: r ? r.hours : undefined, auto: true };
    }).concat(manualHere.map(r => ({ start: r.start, end: r.end, duration: r.hours, manual: true })));

    if (here.length) st.engineHours = r2(here.reduce((s, r) => s + r.hours, 0));
    else if (rawAuto.length) st.engineHours = 0;      // every detected run was noise
    const manSum = manualHere.reduce((s, r) => s + r.hours, 0);
    if (manSum > 0) st.manualEngineHours = r2(manSum); else delete st.manualEngineHours;
    if (st.fuelSegments) st.fuelSegments.motorHours = st.engineHours || 0;

    // Hour meter on every engine event.
    for (const e of st.events) {
      if (e.type !== 'engine') continue;
      const m = tl.byTime[e.time];
      if (m) e.meter = { h: m.h, v: m.v };
      else if (e.engineHours !== undefined && e.engineHours !== null) e.meter = { h: e.engineHours, v: !e.engineHoursEst };
    }

    // Trip figures: duration of engine use and the hour meter before/after.
    st.engineRuns = here.map(r => ({ start: r.start, end: r.end, hours: r.hours, source: r.source,
      startM: r.startM, endM: r.endM, startV: r.startV, endV: r.endV }));
    const t0 = st.startTime || (here[0] && here[0].start) || null;
    let t1 = st.endTime || null;
    if (here.length && (!t1 || here[here.length - 1].end > t1)) t1 = here[here.length - 1].end;
    if (t0 && t1 && tl.runs.length) {
      const startMs = new Date(t0).getTime() - 1;
      st.engineMeterStart = tl.meterAt(startMs);
      st.engineMeterEnd = tl.meterAt(t1);
      st.engineMeterVerified = here.length ? !!here[here.length - 1].endV : null;
    }
  }

  // ── Merge manual events helper (DRY) ───────────────────────────
  function mergeManualEvents(st, baseFn) {
    const ef = readEventsFile(baseFn);
    if (ef.manualEvents.length) {
      st.events = st.events.concat(ef.manualEvents);
      st.events.sort((a, b) => (a.time || '').localeCompare(b.time || ''));
    }
    if (Object.keys(ef.notes).length) {
      for (const ev of st.events) {
        for (const key of noteKeysFor(ev)) {
          if (ef.notes[key]) { ev.note = ef.notes[key]; break; }
        }
      }
    }
    if (ef.logNote) st.logNote = ef.logNote;
    annotateEngine(st, baseFn, ef);
    addEndStopEvent(st);
    annotatePlaces(st);
    return st;
  }

  // ── Log date helper ────────────────────────────────────────────
  function setLogDate(st, fp) {
    if (st.startTime) {
      st.logDate = st.startTime.split('T')[0];
    } else {
      try { st.logDate = fs.statSync(fp).mtime.toISOString().split('T')[0]; }
      catch (e) { st.logDate = new Date().toISOString().split('T')[0]; }
    }
  }

  // ── Rate limiter (per-IP, API endpoints only) ───────────────────
  const rateLimitMap = {};
  const RATE_LIMIT_MAX = 30;       // max requests per window
  const RATE_LIMIT_WINDOW = 10000; // 10 second window
  /**
   * Per-IP rate limiter for the public API. Returns true if request should be blocked.
   * Allows 30 requests per 10-second window per IP address.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @returns {boolean} true if rate limited (response already sent)
   */
  function rateLimit(req, res) {
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    if (!rateLimitMap[ip]) rateLimitMap[ip] = { count: 0, start: now };
    const rl = rateLimitMap[ip];
    if (now - rl.start > RATE_LIMIT_WINDOW) { rl.count = 0; rl.start = now; }
    rl.count++;
    if (rl.count > RATE_LIMIT_MAX) {
      res.writeHead(429);
      res.end(JSON.stringify({ error: 'Too many requests' }));
      return true;
    }
    return false;
  }
  // Cleanup rate limit map periodically (piggyback on existing cleanup)
  const origCleanup = cleanupThrottleMap;
  cleanupThrottleMap = function() {
    origCleanup();
    const now = Date.now();
    for (const ip of Object.keys(rateLimitMap)) {
      if (now - rateLimitMap[ip].start > RATE_LIMIT_WINDOW * 2) delete rateLimitMap[ip];
    }
  };

  // ── Public API server ───────────────────────────────────────────
  function startPublicServer(port) {
    const handler = (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Vary', 'Accept-Encoding');
      if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }
      const url = new URL(req.url, `http://${req.headers.host}`);
      const p = url.pathname;

      // Rate limit API calls (skip static files)
      if (p.startsWith('/api/') && rateLimit(req, res)) return;

      // Gzip wrapper: monkey-patch res.end for JSON responses on /api/* if client supports it.
      // Saves 5-10× on bandwidth for stats responses with track data.
      const acceptsGzip = (req.headers['accept-encoding'] || '').includes('gzip');
      if (acceptsGzip && p.startsWith('/api/') && req.method === 'GET') {
        const origEnd = res.end.bind(res);
        res.end = function(chunk, encoding) {
          // Only compress if response body is large enough to be worth it
          if (typeof chunk === 'string' && chunk.length > 1024 && !res.headersSent) {
            const gzipped = zlib.gzipSync(chunk);
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Content-Length', gzipped.length);
            return origEnd(gzipped);
          }
          return origEnd(chunk, encoding);
        };
      }

      app.debug(`${req.method} ${p}`);

      if (p === '/' || p === '/index.html' || p === '/app.html') {
        const htmlFile = path.join(__dirname, 'public', 'app.html');
        if (fs.existsSync(htmlFile)) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.writeHead(200);
          fs.createReadStream(htmlFile).pipe(res);
        } else { res.writeHead(404); res.end('app.html not found'); }
        return;
      }

      // Map tiles: cached on disk, fetched from the tile servers only when missing or old.
      const tm = p.match(/^\/tiles\/(osm|seamark)\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})\.png$/);
      if (tm && req.method === 'GET') {
        if (!tileCache) { res.writeHead(404); res.end(); return; }
        tileCache.handle(res, tm[1], tm[2], tm[3], tm[4]).catch(() => { if (!res.headersSent) { res.writeHead(404); } res.end(); });
        return;
      }

      // Leaflet, served locally so the map works without internet.
      // Comes from public/vendor/leaflet if present, otherwise from the 'leaflet' npm dependency.
      const lm = p.match(/^\/vendor\/leaflet\/((?:images\/)?[A-Za-z0-9_.-]+\.(?:js|css|png))$/);
      if (lm) {
        const bases = [path.join(__dirname, 'public', 'vendor', 'leaflet')];
        try { bases.push(path.join(path.dirname(require.resolve('leaflet/package.json')), 'dist')); } catch (e) { /* not installed */ }
        const hit = bases.map(b => path.join(b, lm[1])).find(f => fs.existsSync(f));
        if (!hit) { res.writeHead(404); res.end('Not found'); return; }
        const types = { js: 'application/javascript; charset=utf-8', css: 'text/css; charset=utf-8', png: 'image/png' };
        res.setHeader('Content-Type', types[hit.split('.').pop()]);
        res.setHeader('Cache-Control', 'public, max-age=2592000');
        res.writeHead(200);
        fs.createReadStream(hit).pipe(res);
        return;
      }

      // Static PWA files
      const staticFiles = {
        '/manifest.json': { type: 'application/manifest+json', cache: 'public, max-age=86400' },
        '/sw.js':         { type: 'application/javascript', cache: 'no-cache' },
        '/icon.svg':      { type: 'image/svg+xml', cache: 'public, max-age=604800' },
        '/app.css':       { type: 'text/css; charset=utf-8', cache: 'no-cache, no-store, must-revalidate' },
        '/app.js':        { type: 'application/javascript; charset=utf-8', cache: 'no-cache, no-store, must-revalidate' },
        '/parse-worker.js': { type: 'application/javascript; charset=utf-8', cache: 'public, max-age=86400' }
      };
      if (staticFiles[p]) {
        const sf = path.join(__dirname, 'public', p.substring(1));
        if (fs.existsSync(sf)) {
          res.setHeader('Content-Type', staticFiles[p].type);
          res.setHeader('Cache-Control', staticFiles[p].cache);
          res.writeHead(200);
          fs.createReadStream(sf).pipe(res);
        } else { res.writeHead(404); res.end('Not found'); }
        return;
      }

      // Self-hosted font files (Inter, JetBrains Mono) — served from
      // public/fonts/ so the UI never makes an external request at runtime,
      // to Google or anyone else. Only plain filenames are allowed (no
      // path traversal).
      if (p.startsWith('/fonts/') && /^\/fonts\/[a-zA-Z0-9_.-]+\.woff2$/.test(p)) {
        const ff = path.join(__dirname, 'public', 'fonts', path.basename(p));
        if (fs.existsSync(ff)) {
          res.setHeader('Content-Type', 'font/woff2');
          res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
          res.writeHead(200);
          fs.createReadStream(ff).pipe(res);
        } else { res.writeHead(404); res.end('Font not found'); }
        return;
      }

      res.setHeader('Content-Type', 'application/json');
      try {
        // Non-events API routes: GET only
        if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') {
          res.writeHead(405); res.end(JSON.stringify({error:'Method not allowed'})); return;
        }
        if (p === '/api/tiles/status') {
          setNoCacheHeader(res);
          res.end(JSON.stringify(tileCache ? tileCache.status() : { files: 0, mb: 0 })); return;
        }
        // Language endpoints
        if (p === '/api/lang') {
          const available = Object.entries(LANG).map(([code, l]) => ({ code, name: l._name || code }));
          res.end(JSON.stringify({ current: lang(), available })); return;
        }
        const langMatch = p.match(/^\/api\/lang\/([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)$/);
        if (langMatch) {
          const code = langMatch[1];
          const dict = LANG[code];
          if (!dict) { res.writeHead(404); res.end(JSON.stringify({ error: 'Language not found' })); return; }
          // Missing keys show the English text, same as tr() does on the server
          res.end(JSON.stringify(Object.assign({}, LANG.en, dict, { _locale: dict._locale || code }))); return;
        }

        // ── Back-up and restore ──
        if (p === '/api/backup/status' && req.method === 'GET') {
          setNoCacheHeader(res);
          Promise.all([BACKUP.list(backupAllDirs()), BACKUP.listLogs(logDir)]).then(([list, logs]) => {
            const usb = config.backupDirectory || null;
            res.end(JSON.stringify({
              list, usbDirectory: usb,
              logsCount: logs.length, logsBytes: logs.reduce((a, l) => a + l.size, 0),
              usbAvailable: usb ? fs.existsSync(path.dirname(usb)) : null,
              autoDays: config.backupAutoDays !== undefined ? Number(config.backupAutoDays) : 7,
              localDirectory: path.join(logDir, 'backups')
            }));
          }).catch(e => jsonError(res, 500, e.message));
          return;
        }
        if (p === '/api/backup/download' && req.method === 'GET') {
          const name = url.searchParams.get('name');
          if (url.searchParams.get('logs') === '1') {
            // Back-up file plus every log, as one ZIP, streamed (nothing is held in memory).
            (async () => {
              const logs = await BACKUP.listLogs(logDir);
              const total = logs.reduce((a, l) => a + l.size, 0);
              if (total > BACKUP.MAX_ZIP_BYTES) { jsonError(res, 413, 'Logs are too large for one ZIP (' + Math.round(total / 1048576) + ' MB). Copy the log folder instead.'); return; }
              const bundle = await BACKUP.collect(logDir, PKG_VERSION);
              const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
              res.setHeader('Content-Type', 'application/zip');
              res.setHeader('Content-Disposition', `attachment; filename="sailing-log-backup-${stamp}.zip"`);
              setNoCacheHeader(res);
              res.writeHead(200);
              await writeZip(res, [{ name: `backup-${stamp}.json`, data: JSON.stringify(bundle), mtime: new Date() }]
                .concat(logs.map(l => ({ name: 'logs/' + l.name, file: l.file, mtime: l.mtime }))));
            })().catch(e => { if (!res.headersSent) jsonError(res, 500, e.message); else res.destroy(); });
            return;
          }
          const getBundle = name ? BACKUP.load(backupAllDirs(), name) : BACKUP.collect(logDir, PKG_VERSION);
          getBundle.then(b => {
            const fn = name || `backup-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.json`;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="${fn}"`);
            setNoCacheHeader(res);
            res.end(JSON.stringify(b));
          }).catch(e => jsonError(res, 404, e.message));
          return;
        }
        if (p === '/api/backup/save' && req.method === 'POST') {
          runAutoBackup(true).then(r => jsonOk(res, { ok: !!(r && r[0] && r[0].ok), results: r || [] }))
            .catch(e => jsonError(res, 500, e.message));
          return;
        }
        if (p === '/api/backup/restore' && req.method === 'POST') {
          readBody(req, BACKUP.MAX_RESTORE_BYTES, 120000).then(async body => {
            const bundle = body.name ? await BACKUP.load(backupAllDirs(), body.name) : body.bundle;
            const r = await BACKUP.restore(logDir, bundle, PKG_VERSION);
            _jsonCache.clear();
            invalidateEngineHoursCache();
            jsonOk(res, Object.assign({ ok: true }, r));
          }).catch(e => jsonError(res, 400, e.message));
          return;
        }

        // Settings chosen in the web UI. Kept next to the logs, like crew.json.
        if (p === '/api/settings') {
          if (req.method === 'GET') {
            setNoCacheHeader(res);
            res.end(JSON.stringify({ language: lang() })); return;
          }
          if (req.method === 'POST') {
            readBody(req).then(body => {
              if (body.language !== undefined) {
                if (!LANG[body.language]) { jsonError(res, 400, 'Unknown language'); return; }
                const cur = Object.assign({}, readSettings(), { language: body.language });
                writeJSON(settingsPath(), cur, true);
              }
              jsonOk(res, { ok: true, language: lang() });
            }).catch(e => jsonError(res, 400, e.message));
            return;
          }
        }

        if (p === '/api/logs') {
          if (!logDir || !fs.existsSync(logDir)) { res.end('[]'); return; }
          const files = fs.readdirSync(logDir)
            .filter(f => f.startsWith('nmea0183_') && (f.endsWith('.log') || f.endsWith('.log.gz')))
            .sort().reverse().map(f => {
              const s = fs.statSync(path.join(logDir, f));
              const baseName = f.endsWith('.gz') ? f.slice(0, -3) : f;
              return {
                name: baseName,
                size: s.size,
                modified: s.mtime.toISOString(),
                date: baseName.replace('nmea0183_', '').replace('.log', '').replace(/_part\d+/, ''),
                compressed: f.endsWith('.gz'),
                activity: dayActivity(baseName),
                meta: dayMeta(baseName)
              };
            })
            .filter((f, i, arr) => !arr.some((o, j) => j < i && o.name === f.name));
          // Flag duplicates (same date, different part files)
          const dateCounts = {};
          for (const f of files) { dateCounts[f.date] = (dateCounts[f.date] || 0) + 1; }
          for (const f of files) { if (dateCounts[f.date] > 1) f.duplicate = true; }
          res.end(JSON.stringify(files)); return;
        }
        if (p === '/api/stats') {
          setNoCacheHeader(res); // storage counts change after cleanup/compress actions
          // Storage usage
          let storageBytes = 0, logCount = 0, compressedCount = 0, trashCount = 0;
          if (logDir && fs.existsSync(logDir)) {
            for (const f of fs.readdirSync(logDir)) {
              try {
                const sz = fs.statSync(path.join(logDir, f)).size;
                storageBytes += sz;
                if (f.endsWith('.log') || f.endsWith('.log.gz')) logCount++;
                if (f.endsWith('.log.gz')) compressedCount++;
                if (f.endsWith('.del')) trashCount++;
              } catch (e) { /* stat error, skip */ }
            }
          }
          res.end(JSON.stringify({ logDirectory:logDir, language: lang(),
            displayTitle: appTitle(),
            inputSource: config.inputSource || 'nmea0183',
            deltaPaths: config.inputSource === 'signalk' ? Object.keys(deltaState).length : undefined,
            currentLogFile:currentLogDate?`nmea0183_${currentLogDate}${currentFilePart>0?'_part'+currentFilePart:''}.log`:null,
            isLive: lastSentenceTime > 0 && (Date.now() - lastSentenceTime) < 60000,
            lastActivity: lastSentenceTime > 0 ? new Date(lastSentenceTime).toISOString() : null,
            currentFileSizeMB:Math.round(currentFileSize/1048576*100)/100,
            throttledSentences:throttledCount, dedupSentences:dedupCount,
            trackedMMSIs:Object.keys(aisLastSeen).length, sentenceStats,
            storage: { totalMB: Math.round(storageBytes/1048576*10)/10, logCount, compressedCount, trashCount }
          })); return;
        }

        // ── Season overview ──
        const seasonMatch = p.match(/^\/api\/season\/(\d{4})$/);
        if (seasonMatch) {
          const year = seasonMatch[1];
          // TTL cache for season stats
          const sc = seasonCache[year];
          if (sc && (Date.now() - sc.time) < SEASON_CACHE_TTL) {
            res.end(JSON.stringify(sc.data)); return;
          }
          if (!logDir || !fs.existsSync(logDir)) { res.end(JSON.stringify({})); return; }
          const files = fs.readdirSync(logDir)
            .filter(f => f.startsWith('nmea0183_' + year) && (f.endsWith('.log') || f.endsWith('.log.gz')))
            .sort();
          const unique = [...new Set(files.map(f => f.endsWith('.gz') ? f.slice(0, -3) : f))];
          let totalNm = 0, totalEngineH = 0, sailingDays = 0, totalDurationH = 0, pending = 0;
          for (const fn of unique) {
            const resolved = resolveLog(fn);
            if (!resolved) continue;
            // Summary numbers only: this runs for every log of the year on the first screen,
            // so it must never parse (see getSummaryStats). Logs without a cache are built in
            // the background and counted on a later request.
            const st = getSummaryStats(resolved.path);
            if (!st) {
              if (!(currentLogDate && resolved.path.includes(currentLogDate))) { pending++; queueStatsBuild(resolved.path); }
              continue;
            }
            if (st.totalDistanceNm > 0.5) {
              sailingDays++;
              totalNm += st.totalDistanceNm || 0;
              totalDurationH += st.durationHours || 0;
            }
          }

          // Engine hours: use the cross-file timeline calculation (manual events
          // across all logs) rather than summing per-log parsed engine hours,
          // which misses manually-entered hour meter readings.
          // Show hours accumulated this season = currentTotal − baseHours.
          const eng = readEngine();
          const baseHours = eng.config.baseHours || 0;
          const currentTotal = getTotalEngineHours();
          totalEngineH = Math.max(0, currentTotal - baseHours);
          const result = {
            year, sailingDays, totalLogs: unique.length,
            totalDistanceNm: Math.round(totalNm * 100) / 100,
            totalEngineHours: Math.round(totalEngineH * 100) / 100,
            totalDurationHours: Math.round(totalDurationH * 100) / 100,
            complete: pending === 0, pending
          };
          if (pending === 0) seasonCache[year] = { data: result, time: Date.now() }; // never keep a partial total
          res.end(JSON.stringify(result)); return;
        }

        // ── Voyages API ──
        if (p === '/api/voyages') {
          if (req.method === 'GET') {
            setNoCacheHeader(res);
            const vd = readVoyages();
            res.end(JSON.stringify(vd.voyages)); return;
          }
          if (req.method === 'POST') {
            readBody(req).then(body => {
              const vd = readVoyages();

              if (body.action === 'create') {
                const v = {
                  id: 'v_' + Date.now(),
                  name: String(body.name || 'Unnamed voyage').substring(0, 200),
                  logs: Array.isArray(body.logs) ? body.logs.filter(f => validFn(f)) : [],
                  note: body.note ? String(body.note).substring(0, 2000) : '',
                  created: new Date().toISOString()
                };
                vd.voyages.push(v);
                writeVoyages(vd);
                res.end(JSON.stringify({ ok: true, voyage: v }));
              } else if (body.action === 'update') {
                const v = vd.voyages.find(v => v.id === body.id);
                if (!v) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
                if (body.name !== undefined) v.name = String(body.name).substring(0, 200);
                if (body.logs !== undefined) v.logs = Array.isArray(body.logs) ? body.logs.filter(f => validFn(f)) : v.logs;
                if (body.note !== undefined) v.note = String(body.note).substring(0, 2000);
                writeVoyages(vd);
                res.end(JSON.stringify({ ok: true, voyage: v }));
              } else if (body.action === 'delete') {
                const idx = vd.voyages.findIndex(v => v.id === body.id);
                if (idx < 0) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
                vd.voyages.splice(idx, 1);
                writeVoyages(vd);
                res.end(JSON.stringify({ ok: true }));
              } else {
                res.writeHead(400); res.end(JSON.stringify({ error: 'Unknown action' }));
              }
            }).catch(err => { res.writeHead(400); res.end(JSON.stringify({ error: err.message })); });
            return;
          }
        }

        // Auto-voyage detection: group consecutive log days with < N hours gap
        if (p === '/api/voyages/auto-detect') {
          if (!logDir || !fs.existsSync(logDir)) { res.end('[]'); return; }
          const files = fs.readdirSync(logDir)
            .filter(f => f.startsWith('nmea0183_') && (f.endsWith('.log') || f.endsWith('.log.gz')))
            .sort();
          // Deduplicate
          const seen = new Set();
          const unique = files.filter(f => {
            const base = f.endsWith('.gz') ? f.slice(0, -3) : f;
            if (seen.has(base)) return false;
            seen.add(base);
            return true;
          }).map(f => f.endsWith('.gz') ? f.slice(0, -3) : f);

          // Logs that have no cache at all are parsed first (asynchronously), then this request
          // runs again and only reads start/end from the caches.
          if (!req._warmed) {
            const cold = unique.map(f => resolveLog(f)).filter(r => r && !getSummaryStats(r.path));
            if (cold.length) {
              req._warmed = true;
              warmStats(cold.map(r => ({ fp: r.path }))).then(() => handler(req, res))
                .catch(e => jsonError(res, 500, e.message));
              return;
            }
          }
          // Get start/end times for each log
          const logMeta = [];
          for (const fn of unique) {
            const resolved = resolveLog(fn);
            if (!resolved) continue;
            try {
              const st = getSummaryStats(resolved.path);
              if (st && st.startTime) {
                logMeta.push({ name: fn, start: st.startTime, end: st.endTime || st.startTime });
              }
            } catch (e) { app.debug(`Voyage detect skip ${fn}: ${e.message}`); }
          }

          // Group: consecutive logs with < 24 hour gap between end of one and start of next
          const maxGapMs = 24 * 3600000;
          const groups = [];
          let current = null;
          for (const lm of logMeta) {
            if (!current) {
              current = { logs: [lm.name], start: lm.start, end: lm.end };
            } else {
              const gap = new Date(lm.start) - new Date(current.end);
              if (gap < maxGapMs) {
                current.logs.push(lm.name);
                current.end = lm.end;
              } else {
                if (current.logs.length > 1) groups.push(current);
                current = { logs: [lm.name], start: lm.start, end: lm.end };
              }
            }
          }
          if (current && current.logs.length > 1) groups.push(current);

          // Filter out groups that already exist as voyages
          const vd = readVoyages();
          const existingLogSets = vd.voyages.map(v => v.logs.join(','));
          const suggestions = groups.filter(g => !existingLogSets.includes(g.logs.join(',')))
            .map(g => ({
              logs: g.logs,
              start: g.start,
              end: g.end,
              days: g.logs.length,
              suggestedName: g.start.split('T')[0] + ' → ' + g.end.split('T')[0]
            }));

          res.end(JSON.stringify(suggestions)); return;
        }

        // ── Cache warm-up ──
        if (p === '/api/cache/warm') {
          if (req.method === 'POST') {
            if (!logDir || !fs.existsSync(logDir)) { res.end(JSON.stringify({ warmed: 0 })); return; }
            const files = fs.readdirSync(logDir)
              .filter(f => f.startsWith('nmea0183_') && (f.endsWith('.log') || f.endsWith('.log.gz')));
            const unique = [...new Set(files.map(f => f.endsWith('.gz') ? f.slice(0, -3) : f))];
            let warmed = 0, skipped = 0;
            for (const fn of unique) {
              const resolved = resolveLog(fn);
              if (!resolved) continue;
              // Check if disk cache exists and is fresh
              if (diskStatsFresh(resolved.path)) { skipped++; continue; }
              queueStatsBuild(resolved.path); // built in the background, one at a time
              warmed++;
            }
            res.end(JSON.stringify({ warmed, skipped, total: unique.length })); return;
          }
        }

        // ── Trash API ──
        if (p === '/api/trash') {
          if (req.method === 'GET') {
            if (!logDir || !fs.existsSync(logDir)) { res.end('[]'); return; }
            const files = fs.readdirSync(logDir)
              .filter(f => f.startsWith('nmea0183_') && (f.endsWith('.log.del') || f.endsWith('.log.gz.del')))
              .sort().reverse().map(f => {
                const s = fs.statSync(path.join(logDir, f));
                const baseName = f.replace('.del', '');
                return { name: baseName, size: s.size, modified: s.mtime.toISOString(),
                  date: baseName.replace('nmea0183_', '').replace('.log.gz', '').replace('.log', '').replace(/_part\d+/, '') };
              });
            res.end(JSON.stringify(files)); return;
          }
          if (req.method === 'POST') {
            readBody(req).then(body => {
              if (body.action === 'restore') {
                const fn = validFn(body.name);
                if (!fn) { res.writeHead(400); res.end(JSON.stringify({ error: 'Invalid' })); return; }
                const delPath = path.join(logDir, fn + '.del');
                const restorePath = path.join(logDir, fn);
                if (!fs.existsSync(delPath)) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
                try {
                  fs.renameSync(delPath, restorePath);
                  const efpDel = eventsFilePath(fn) + '.del';
                  if (fs.existsSync(efpDel)) fs.renameSync(efpDel, eventsFilePath(fn));
                  res.end(JSON.stringify({ ok: true, restored: fn }));
                } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
              } else if (body.action === 'empty') {
                try {
                  const dels = fs.readdirSync(logDir).filter(f => f.endsWith('.del'));
                  for (const f of dels) fs.unlinkSync(path.join(logDir, f));
                  res.end(JSON.stringify({ ok: true, removed: dels.length }));
                } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
              } else if (body.action === 'delete') {
                const fn = validFn(body.name);
                if (!fn) { res.writeHead(400); res.end(JSON.stringify({ error: 'Invalid' })); return; }
                const delPath = path.join(logDir, fn + '.del');
                if (!fs.existsSync(delPath)) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
                try {
                  fs.unlinkSync(delPath);
                  const efpDel = eventsFilePath(fn) + '.del';
                  if (fs.existsSync(efpDel)) fs.unlinkSync(efpDel);
                  res.end(JSON.stringify({ ok: true, deleted: fn }));
                } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
              } else {
                res.writeHead(400); res.end(JSON.stringify({ error: 'Unknown action' }));
              }
            }).catch(err => { res.writeHead(400); res.end(JSON.stringify({ error: err.message })); });
            return;
          }
        }

        // ── Hour meter as it was (or is estimated to have been) at a moment: ?at=<ISO> ──
        if (p === '/api/engine/meter' && req.method === 'GET') {
          setNoCacheHeader(res);
          const at = url.searchParams.get('at');
          const tl = getEngineTimeline();
          const h = at && !isNaN(new Date(at).getTime()) ? tl.meterAt(at) : null;
          res.end(JSON.stringify({ hours: h === null ? tl.total : h, known: h !== null }));
          return;
        }

        // ── Engine / Fuel API ──
        if (p === '/api/engine') {
          if (req.method === 'GET') {
            setNoCacheHeader(res);
            const eng = readEngine();
            const _tl = getEngineTimeline();
            eng.totalHours = _tl.total;
            eng.totalVerified = _tl.totalVerified;      // false: an estimate built on the last reading
            eng.lastVerified = _tl.lastVerified;        // { hours, time } of the last typed-in reading
            eng.open = _tl.open || [];                  // "on" events that never got an "off"
            // Every manual engine event of every day, slim: lets the form see across midnight.
            try {
              eng.engineEvents = collectEngineInputs().manualEvents
                .map(e => ({ time: e.time, engineState: e.engineState, engineHours: e.engineHours, engineHoursEst: e.engineHoursEst }))
                .sort((a, b) => a.time.localeCompare(b.time));
            } catch (e) { eng.engineEvents = []; }
            // Live tank level from SignalK
            try {
              const tankPath = eng.config.tankSensorPath || 'tanks.fuel.0.currentLevel';
              const tankVal = app.getSelfPath(tankPath);
              eng.tankLevel = (tankVal && tankVal.value !== undefined) ? tankVal.value : null;
            } catch (e) { eng.tankLevel = null; }
            // Calculate fuel stats
            if (eng.fuelLog.length >= 2) {
              const fullTanks = eng.fuelLog.filter(f => f.fullTank);
              if (fullTanks.length >= 2) {
                let totalL = 0, totalH = 0;
                for (let i = 1; i < fullTanks.length; i++) {
                  totalL += fullTanks[i].liters || 0;
                  totalH += (fullTanks[i].hours || 0) - (fullTanks[i - 1].hours || 0);
                }
                eng.avgConsumption = totalH > 0 ? Math.round(totalL / totalH * 100) / 100 : null;
              }
            }
            if (!eng.avgConsumption && eng.fuelLog.length) {
              const totalL = eng.fuelLog.reduce((s, f) => s + (f.liters || 0), 0);
              const lastH = eng.fuelLog[eng.fuelLog.length - 1].hours || 0;
              const firstH = eng.fuelLog[0].hours || 0;
              const dH = lastH - firstH;
              eng.avgConsumption = dH > 0 ? Math.round(totalL / dH * 100) / 100 : null;
            }
            res.end(JSON.stringify(eng)); return;
          }
          if (req.method === 'POST') {
            readBody(req).then(body => {
              const eng = readEngine();

              if (body.action === 'config') {
                // Update config: {action:'config', tankCapacityLiters, baseHours, tankSensorPath}
                if (body.tankCapacityLiters !== undefined) eng.config.tankCapacityLiters = Number(body.tankCapacityLiters);
                if (body.baseHours !== undefined) eng.config.baseHours = Number(body.baseHours);
                if (body.tankSensorPath !== undefined) eng.config.tankSensorPath = String(body.tankSensorPath);
                writeEngine(eng);
                res.end(JSON.stringify({ ok: true }));

              } else if (body.action === 'addFuel') {
                // {action:'addFuel', date, hours, liters, pricePerLiter, totalCost, fullTank, note}
                eng.fuelLog.push({
                  id: 'f_' + Date.now(),
                  date: body.date || new Date().toISOString().split('T')[0],
                  hours: Number(body.hours) || 0,
                  liters: Number(body.liters) || 0,
                  pricePerLiter: body.pricePerLiter !== undefined ? Number(body.pricePerLiter) : null,
                  totalCost: body.totalCost !== undefined ? Number(body.totalCost) : null,
                  fullTank: !!body.fullTank,
                  note: body.note ? String(body.note).substring(0, 500) : ''
                });
                eng.fuelLog.sort((a, b) => (a.date + ':' + a.hours).localeCompare(b.date + ':' + b.hours));
                writeEngine(eng);
                res.end(JSON.stringify({ ok: true }));

              } else if (body.action === 'deleteFuel') {
                eng.fuelLog = eng.fuelLog.filter(f => f.id !== body.id);
                writeEngine(eng);
                res.end(JSON.stringify({ ok: true }));

              } else if (body.action === 'addMaintenance') {
                // {action:'addMaintenance', date, hours, type, note}
                eng.maintenance.push({
                  id: 'm_' + Date.now(),
                  date: body.date || new Date().toISOString().split('T')[0],
                  hours: Number(body.hours) || 0,
                  type: String(body.type || 'other'),
                  note: body.note ? String(body.note).substring(0, 500) : ''
                });
                eng.maintenance.sort((a, b) => b.date.localeCompare(a.date));
                writeEngine(eng);
                res.end(JSON.stringify({ ok: true }));

              } else if (body.action === 'deleteMaintenance') {
                eng.maintenance = eng.maintenance.filter(m => m.id !== body.id);
                writeEngine(eng);
                res.end(JSON.stringify({ ok: true }));

              } else if (body.action === 'updateFuel') {
                // {action:'updateFuel', id, date?, hours?, liters?, pricePerLiter?, totalCost?, fullTank?, note?}
                const item = eng.fuelLog.find(f => f.id === body.id);
                if (!item) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
                if (body.date !== undefined) item.date = body.date;
                if (body.hours !== undefined) item.hours = Number(body.hours);
                if (body.liters !== undefined) item.liters = Number(body.liters);
                if (body.pricePerLiter !== undefined) item.pricePerLiter = body.pricePerLiter !== null ? Number(body.pricePerLiter) : null;
                if (body.totalCost !== undefined) item.totalCost = body.totalCost !== null ? Number(body.totalCost) : null;
                if (body.fullTank !== undefined) item.fullTank = !!body.fullTank;
                if (body.note !== undefined) item.note = String(body.note).substring(0, 500);
                eng.fuelLog.sort((a, b) => (a.date + ':' + a.hours).localeCompare(b.date + ':' + b.hours));
                writeEngine(eng);
                res.end(JSON.stringify({ ok: true }));

              } else if (body.action === 'updateMaintenance') {
                // {action:'updateMaintenance', id, date?, hours?, type?, note?}
                const item = eng.maintenance.find(m => m.id === body.id);
                if (!item) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
                if (body.date !== undefined) item.date = body.date;
                if (body.hours !== undefined) item.hours = Number(body.hours);
                if (body.type !== undefined) item.type = String(body.type);
                if (body.note !== undefined) item.note = String(body.note).substring(0, 500);
                eng.maintenance.sort((a, b) => b.date.localeCompare(a.date));
                writeEngine(eng);
                res.end(JSON.stringify({ ok: true }));

              } else if (body.action === 'updateSchedule') {
                // {action:'updateSchedule', schedule: [{type,intervalHours,intervalMonths,label}]}
                eng.schedule = Array.isArray(body.schedule) ? body.schedule : eng.schedule;
                writeEngine(eng);
                res.end(JSON.stringify({ ok: true }));

              } else {
                res.writeHead(400); res.end(JSON.stringify({ error: 'Unknown action' }));
              }
            }).catch(err => { res.writeHead(400); res.end(JSON.stringify({ error: err.message })); });
            return;
          }
        }

        // ── Power / Electrical API ──
        if (p === '/api/power') {
          setNoCacheHeader(res); // live values — must never be served stale
          const paths = {
            'electrical.batteries.0.voltage': 'voltage',
            'electrical.batteries.0.current': 'current',
            'electrical.batteries.0.capacity.stateOfCharge': 'soc',
            'electrical.batteries.0.temperature': 'batteryTemp',
            'electrical.batteries.1.voltage': 'voltage2',
            'electrical.batteries.1.current': 'current2',
            'electrical.chargers.0.current': 'chargerCurrent',
            'electrical.alternators.0.current': 'alternatorCurrent',
            'electrical.solar.0.current': 'solarCurrent',
            'electrical.solar.0.voltage': 'solarVoltage'
          };
          const data = {};
          for (const [skPath, key] of Object.entries(paths)) {
            try {
              const val = app.getSelfPath(skPath);
              data[key] = (val && val.value !== undefined) ? val.value : null;
            } catch (e) { data[key] = null; }
          }
          // Convert units
          if (data.soc !== null) data.soc = Math.round(data.soc * 100);
          if (data.batteryTemp !== null) data.batteryTemp = Math.round((data.batteryTemp - 273.15) * 10) / 10;
          // Calculate power
          if (data.voltage !== null && data.current !== null) data.watts = Math.round(data.voltage * data.current);
          // Ah estimation from current day's log
          data.todayAh = null;
          const todayRes = resolveLog('nmea0183_' + getDateString() + '.log');
          if (!todayRes) { res.end(JSON.stringify(data)); return; }
          getCachedStatsAsync(todayRes.path)
            .then(st => { if (st && st.ahConsumed) data.todayAh = st.ahConsumed; })
            .catch(e => app.debug(`Power Ah lookup: ${e.message}`))
            .then(() => res.end(JSON.stringify(data)));
          return;
        }

        // ── Crew API ──
        // ── Named places: GET list, POST {action:'set', lat, lon, name, id?} | {action:'delete', id} ──
        if (p === '/api/places') {
          if (req.method === 'GET') { setNoCacheHeader(res); res.end(JSON.stringify({ places: readPlaces() })); return; }
          if (req.method === 'POST') {
            readBody(req).then(body => {
              let list = readPlaces().slice();
              if (body.action === 'delete') {
                list = list.filter(x => x.id !== body.id);
                writePlaces(list);
                jsonOk(res, { ok: true });
              } else if (body.action === 'set') {
                const name = String(body.name || '').trim().substring(0, 100);
                const lat = parseFloat(body.lat), lon = parseFloat(body.lon);
                if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) { jsonError(res, 400, 'lat/lon required'); return; }
                // Rename the place the position is already part of, otherwise make a new one.
                let target = body.id ? list.find(x => x.id === body.id) : null;
                if (!target) target = list.find(x => distM(lat, lon, x.lat, x.lon) <= (x.radiusM || PLACE_DEFAULT_RADIUS_M));
                if (!name) {
                  if (target) list = list.filter(x => x !== target);
                } else if (target) {
                  target.name = name;
                } else {
                  list.push({ id: 'p_' + Date.now(), name, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, radiusM: PLACE_DEFAULT_RADIUS_M });
                }
                writePlaces(list);
                jsonOk(res, { ok: true });
              } else {
                jsonError(res, 400, 'Unknown action');
              }
            }).catch(err => jsonError(res, 400, err.message));
            return;
          }
          jsonError(res, 405, 'Method not allowed'); return;
        }

        if (p === '/api/crew') {
          if (req.method === 'GET') {
            setNoCacheHeader(res);
            res.end(JSON.stringify(readCrew())); return;
          }
          if (req.method === 'POST') {
            readBody(req).then(body => {
              const crew = readCrew();
              if (body.action === 'add') {
                crew.members.push({
                  id: 'c_' + Date.now(),
                  name: String(body.name || '').substring(0, 200),
                  role: ['skipper', 'mate', 'crew', 'guest'].includes(body.role) ? body.role : 'crew',
                  cert: body.cert ? String(body.cert).substring(0, 500) : ''
                });
                writeCrew(crew);
                jsonOk(res, { ok: true });
              } else if (body.action === 'update') {
                const m = crew.members.find(x => x.id === body.id);
                if (!m) { jsonError(res, 404, 'Not found'); return; }
                if (body.name !== undefined) m.name = String(body.name).substring(0, 200);
                if (body.role !== undefined && ['skipper', 'mate', 'crew', 'guest'].includes(body.role)) m.role = body.role;
                if (body.cert !== undefined) m.cert = String(body.cert).substring(0, 500);
                writeCrew(crew);
                jsonOk(res, { ok: true });
              } else if (body.action === 'delete') {
                crew.members = crew.members.filter(x => x.id !== body.id);
                writeCrew(crew);
                jsonOk(res, { ok: true });
              } else {
                jsonError(res, 400, 'Unknown action');
              }
            }).catch(e => jsonError(res, 400, e.message));
            return;
          }
        }

        // ── Report API ──
        const reportMatch = p.match(/^\/api\/logs\/([^/]+)\/report$/);
        if (reportMatch) {
          const fn = validFn(reportMatch[1]);
          if (!fn) { jsonError(res, 400, 'Invalid'); return; }
          const resolved = resolveLog(fn);
          if (!resolved) { jsonError(res, 404, 'Not found'); return; }
          if (deferUntilWarm(req, res, [{ fp: resolved.path }], handler)) return;
          const st = getCachedStats(resolved.path);
          if (!st) { jsonError(res, 500, 'Parse failed'); return; }
          const baseFn = fn.endsWith('.gz') ? fn.slice(0, -3) : fn;
          st.filename = baseFn;
          setLogDate(st, resolved.path);
          mergeManualEvents(st, baseFn);
          // Attach avg consumption for fuel estimate
          try {
            const eng = readEngine();
            if (eng.avgConsumption && st.fuelSegments) {
              st.fuelSegments.estimatedLiters = st.engineHours * eng.avgConsumption;
            }
          } catch (e) { /* no engine data */ }
          const format = url.searchParams.get('format') || 'markdown';
          const md = generateDayReport(st, readEngine(), reqLang(url));
          if (format === 'json') {
            res.end(JSON.stringify({ markdown: md, stats: st })); return;
          }
          // Return markdown
          res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
          res.end(md); return;
        }


        const voyageMatch = p.match(/^\/api\/voyages\/([^/]+?)(?:\/(stats|gpx|csv))?$/);
        if (voyageMatch) {
          const vid = voyageMatch[1];
          const vAction = voyageMatch[2];
          const vd = readVoyages();
          const voyage = vd.voyages.find(v => v.id === vid);
          if (!voyage) { res.writeHead(404); res.end(JSON.stringify({ error: 'Voyage not found' })); return; }

          // The combine code below is synchronous: parse any cold day asynchronously first.
          {
            const wantFull = vAction === 'gpx', wantAIS = wantFull && url.searchParams.get('ais') === '1';
            const items = [];
            for (const logFn of voyage.logs) {
              const r = resolveLog(logFn);
              if (!r) continue;
              items.push({ fp: r.path, opts: { fullTrack: wantFull } });
              if (wantAIS) items.push({ fp: r.path, opts: { fullTrack: false, includeAIS: true } });
            }
            if (deferUntilWarm(req, res, items, handler)) return;
          }

          // Parse all logs in this voyage (cached)
          const dayStats = [];
          const missingLogs = [];
          for (const logFn of voyage.logs) {
            const resolved2 = resolveLog(logFn);
            if (!resolved2) { missingLogs.push(logFn); continue; }
            const useFullTrack = vAction === 'gpx';
            const st = getCachedStats(resolved2.path, { fullTrack: useFullTrack });
            if (!st) { missingLogs.push(logFn); continue; }
            st.filename = logFn;
            setLogDate(st, resolved2.path);
            mergeManualEvents(st, logFn);
            dayStats.push(st);
          }

          // Sort by actual log date so startTime/endTime/perDay are chronological
          dayStats.sort((a, b) => {
            const ta = a.startTime || a.logDate || '';
            const tb = b.startTime || b.logDate || '';
            return ta.localeCompare(tb);
          });

          // Build combined stats
          const combined = {
            id: voyage.id,
            name: voyage.name,
            note: voyage.note || '',
            days: dayStats.length,
            logs: voyage.logs,
            missingLogs: missingLogs.length ? missingLogs : undefined,
            // Combined track (all days concatenated)
            track: dayStats.flatMap(d => d.track || []),
            // Totals
            totalDistanceNm: Math.round(dayStats.reduce((s, d) => s + (d.totalDistanceNm || 0), 0) * 100) / 100,
            totalEngineHours: Math.round(dayStats.reduce((s, d) => s + (d.engineHours || 0), 0) * 100) / 100,
            totalEnginePeriods: dayStats.reduce((s, d) => s + (d.enginePeriods ? d.enginePeriods.length : 0), 0),
            engineMeterStart: (dayStats.find(d => d.engineMeterStart != null) || {}).engineMeterStart ?? null,
            engineMeterEnd: ([...dayStats].reverse().find(d => d.engineMeterEnd != null) || {}).engineMeterEnd ?? null,
            startTime: dayStats.reduce((m, d) => !m || (d.startTime && d.startTime < m) ? d.startTime : m, null),
            endTime: dayStats.reduce((m, d) => !m || (d.endTime && d.endTime > m) ? d.endTime : m, null),
            durationHours: null,
            // Averages & maxes across all days
            sogAvgKn: null, sogMaxKn: null, twsAvgKn: null, twsMaxKn: null,
            // All events merged
            events: dayStats.flatMap(d => (d.events || []).map(ev =>
              Object.assign({}, ev, { logFile: d.filename, logDate: d.logDate })
            )).sort((a, b) => (a.time || '').localeCompare(b.time || '')),
            // Per-day breakdown
            perDay: dayStats.map(d => ({
              filename: d.filename, logDate: d.logDate,
              distanceNm: d.totalDistanceNm, durationHours: d.durationHours,
              transitHours: d.transitHours || 0,
              anchorHours: d.anchorHours || 0,
              mooredHours: d.mooredHours || 0,
              sogAvgKn: d.sogAvgKn, sogMaxKn: d.sogMaxKn,
              twsAvgKn: d.twsAvgKn, twsMaxKn: d.twsMaxKn,
              engineHours: d.engineHours,
              eventCount: d.events ? d.events.length : 0,
              trackPoints: d.trackPoints
            }))
          };
          // Compute totals
          if (combined.startTime && combined.endTime) {
            combined.durationHours = Math.round((new Date(combined.endTime) - new Date(combined.startTime)) / 3600000 * 100) / 100;
          }
          // Weighted SOG avg, overall max
          const totalSogSamples = dayStats.reduce((s, d) => s + (d.sogSamples || 0), 0);
          if (totalSogSamples > 0) {
            combined.sogAvgKn = Math.round(dayStats.reduce((s, d) => s + (d.sogAvgKn || 0) * (d.sogSamples || 0), 0) / totalSogSamples * 100) / 100;
          }
          combined.sogMaxKn = dayStats.reduce((m, d) => Math.max(m, d.sogMaxKn || 0), 0) || null;
          const totalTwsSamples = dayStats.reduce((s, d) => s + (d.twsSamples || 0), 0);
          if (totalTwsSamples > 0) {
            combined.twsAvgKn = Math.round(dayStats.reduce((s, d) => s + (d.twsAvgKn || 0) * (d.twsSamples || 0), 0) / totalTwsSamples * 100) / 100;
          }
          combined.twsMaxKn = dayStats.reduce((m, d) => Math.max(m, d.twsMaxKn || 0), 0) || null;
          // Best day
          combined.bestDistance = combined.perDay.reduce((best, d) => (!best || (d.distanceNm || 0) > (best.distanceNm || 0)) ? d : best, null);
          combined.bestSpeed = combined.perDay.reduce((best, d) => (!best || (d.sogMaxKn || 0) > (best.sogMaxKn || 0)) ? d : best, null);

          // Depth aggregation across days
          const depthDays = dayStats.filter(d => d.depthSamples > 0);
          if (depthDays.length) {
            combined.depthMinM = Math.min(...depthDays.map(d => d.depthMinM));
            combined.depthMaxM = Math.max(...depthDays.map(d => d.depthMaxM));
            const totalDepthSamples = depthDays.reduce((s, d) => s + d.depthSamples, 0);
            combined.depthAvgM = Math.round(depthDays.reduce((s, d) => s + (d.depthAvgM || 0) * d.depthSamples, 0) / totalDepthSamples * 10) / 10;
            combined.depthSamples = totalDepthSamples;
            // Shallowest across all days
            let globalShallowest = null;
            for (const d of depthDays) {
              if (d.shallowest && (!globalShallowest || d.shallowest.depth < globalShallowest.depth)) globalShallowest = d.shallowest;
            }
            combined.shallowest = globalShallowest;
          }

          // Autopilot aggregation
          const hdgDays = dayStats.filter(d => d.hdgSamples > 0);
          const rsaDays = dayStats.filter(d => d.rsaSamples > 0);
          const xteDays = dayStats.filter(d => d.xteSamples > 0);
          if (rsaDays.length) {
            const totalRsa = rsaDays.reduce((s, d) => s + d.rsaSamples, 0);
            combined.rsaAvgDeg = Math.round(rsaDays.reduce((s, d) => s + (d.rsaAvgDeg || 0) * d.rsaSamples, 0) / totalRsa * 10) / 10;
            combined.rsaMaxDeg = Math.max(...rsaDays.map(d => d.rsaMaxDeg || 0));
            combined.rsaSamples = totalRsa;
          }
          if (xteDays.length) {
            const totalXte = xteDays.reduce((s, d) => s + d.xteSamples, 0);
            combined.xteAvgNm = Math.round(xteDays.reduce((s, d) => s + (d.xteAvgNm || 0) * d.xteSamples, 0) / totalXte * 100) / 100;
            combined.xteMaxNm = Math.max(...xteDays.map(d => d.xteMaxNm || 0));
            combined.xteSamples = totalXte;
          }
          const allApSegs = dayStats.flatMap(d => d.apSegments || []);
          if (allApSegs.length) combined.apSegments = allApSegs;

          if (!vAction || vAction === 'stats') {
            res.end(JSON.stringify(combined)); return;
          }
          if (vAction === 'gpx') {
            const wantAIS = url.searchParams.get('ais') === '1';
            // Re-parse with AIS if requested
            if (wantAIS) {
              const allAIS = {};
              for (const ds of dayStats) {
                const resolved3 = resolveLog(ds.filename);
                if (!resolved3) continue;
                const aisSt = getCachedStats(resolved3.path, { fullTrack: false, includeAIS: true });
                if (aisSt.aisVessels) {
                  for (const [mmsi, pts] of Object.entries(aisSt.aisVessels)) {
                    if (!allAIS[mmsi]) allAIS[mmsi] = [];
                    allAIS[mmsi] = allAIS[mmsi].concat(pts);
                  }
                }
              }
              combined.aisVessels = allAIS;
            }
            const gpx = toGPX(Object.assign({}, combined, { events: localizeEvents(combined.events, reqLang(url)) }),
              { name: voyage.name, includeEvents: true, includeAIS: wantAIS, perDay: combined.perDay });
            res.writeHead(200, {
              'Content-Type': 'application/gpx+xml',
              'Content-Disposition': `attachment; filename="${voyage.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.gpx"`
            });
            res.end(gpx); return;
          }
          if (vAction === 'csv') {
            combined.filename = voyage.name;
            const csv = toCSV(Object.assign({}, combined, { events: localizeEvents(combined.events, reqLang(url)) }));
            res.writeHead(200, {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="${voyage.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.csv"`
            });
            res.end(csv); return;
          }
        }
        const m = p.match(/^\/api\/logs\/([^/]+?)(?:\/(stats|download|weather|events|gpx|csv|clean|series|replay|polarperf))?$/);
        if (m) {
          const fn = validFn(m[1]);
          if (!fn) { res.writeHead(400); res.end(JSON.stringify({error:'Invalid'})); return; }
          const baseFn = fn.endsWith('.gz') ? fn.slice(0, -3) : fn;
          const resolved = resolveLog(baseFn);
          if (!resolved) { res.writeHead(404); res.end(JSON.stringify({error:'Not found'})); return; }
          const fp = resolved.path;
          const action = m[2];

          // These actions use synchronous code on the parsed log: parse a cold log first, asynchronously.
          if (req.method === 'GET' && ['csv', 'gpx', 'weather', 'series', 'polarperf'].includes(action)) {
            const opts = action === 'gpx' ? { fullTrack: true, includeAIS: url.searchParams.get('ais') === '1' } : undefined;
            if (deferUntilWarm(req, res, [{ fp, opts }], handler)) return;
          }

          // Soft-delete: rename .log to .log.del
          if (req.method === 'DELETE' && !action) {
            // Block deletion of the currently active log file
            if (currentLogDate && baseFn.includes(currentLogDate)) {
              res.writeHead(409); res.end(JSON.stringify({ error: 'Cannot delete the active log file' })); return;
            }
            // Block deletion if log is part of a voyage
            const vd = readVoyages();
            const inVoyages = vd.voyages.filter(v => v.logs.includes(baseFn));
            if (inVoyages.length) {
              const names = inVoyages.map(v => v.name).join(', ');
              res.writeHead(409); res.end(JSON.stringify({ error: 'Log is part of voyage: ' + names, voyages: inVoyages.map(v => v.name) })); return;
            }
            try {
              const delPath = fp + '.del';
              fs.renameSync(fp, delPath);
              // Also move events sidecar
              const efp = eventsFilePath(baseFn);
              if (fs.existsSync(efp)) fs.renameSync(efp, efp + '.del');
              invalidateCache(fp);
              res.end(JSON.stringify({ deleted: baseFn }));
            } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
            return;
          }

          if (action === 'gpx') {
            const wantAIS = url.searchParams.get('ais') === '1';
            const st = getCachedStats(fp, { fullTrack: true, includeAIS: wantAIS });
            mergeManualEvents(st, baseFn);
            st.filename = baseFn;
            const includeEvents = url.searchParams.get('events') !== '0';
            const gpxName = baseFn.replace('nmea0183_', '').replace('.log', '');
            const gpx = toGPX(Object.assign({}, st, { events: localizeEvents(st.events, reqLang(url)) }),
              { name: gpxName, includeEvents, includeAIS: wantAIS });
            const dlName = baseFn.replace('.log', '.gpx');
            res.writeHead(200, {
              'Content-Type': 'application/gpx+xml',
              'Content-Disposition': `attachment; filename="${dlName}"`
            });
            res.end(gpx); return;
          }

          if (action === 'csv') {
            const st = getCachedStats(fp);
            st.filename = baseFn;
            setLogDate(st, fp);
            mergeManualEvents(st, baseFn);
            const csv = toCSV(Object.assign({}, st, { events: localizeEvents(st.events, reqLang(url)) }));
            const dlName = baseFn.replace('.log', '.csv');
            res.writeHead(200, {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="${dlName}"`
            });
            res.end(csv); return;
          }

          if (action === 'stats') {
            getCachedStatsAsync(fp).then(st => {
              st.filename = baseFn;
              st.compressed = resolved.gz;
              setLogDate(st, fp);
              mergeManualEvents(st, baseFn);
              setStatsCacheHeader(res, baseFn);
              res.end(JSON.stringify(st));
            }).catch(e => {
              res.writeHead(500);
              res.end(JSON.stringify({ error: e.message }));
            });
            return;
          }

          if (action === 'events') {
            if (req.method === 'GET') {
              setNoCacheHeader(res);
              const ef = readEventsFile(baseFn);
              res.end(JSON.stringify(ef)); return;
            }
            if (req.method === 'POST') {
              app.debug(`Events POST for ${fn}`);
              readBody(req).then(body => {
                app.debug(`Events body: ${JSON.stringify(body).substring(0, 200)}`);
                const ef = readEventsFile(baseFn);
                if (body.action === 'add') {
                  // Add manual event: {action:'add', type, detail, time?, note?, engineState?, engineHours?}
                  const VALID_TYPES = ['hazard','sighting','vhf','note','custom','engine'];
                  const evType = VALID_TYPES.includes(body.type) ? body.type : 'note';
                  const ev = {
                    type: evType,
                    time: body.time || new Date().toISOString(),
                    detail: String(body.detail || '').substring(0, 500),
                    manual: true
                  };
                  if (body.note) ev.note = String(body.note).substring(0, 1000);
                  // Engine-specific fields: state (on/off) and reading on engine hour meter
                  if (evType === 'engine') {
                    if (body.engineState === 'on' || body.engineState === 'off') {
                      // Server-side guard: refuse two consecutive identical states.
                      // The frontend already checks this, but the API is reachable
                      // directly, and this is exactly the bug that silently dropped
                      // engine sessions from the hours total in the past.
                      // Across all days: an "on" at 23:30 is still on when the log of the next day is opened.
                      const priorEngine = collectEngineInputs().manualEvents
                        .filter(e => e.time < ev.time)
                        .sort((a, b) => a.time.localeCompare(b.time))
                        .pop();
                      if (priorEngine && priorEngine.engineState === body.engineState) {
                        res.writeHead(409);
                        res.end(JSON.stringify({
                          error: `Cannot log engine "${body.engineState}" twice in a row — engine is already ${body.engineState} as of ${priorEngine.time}`
                        }));
                        return;
                      }
                      ev.engineState = body.engineState;
                    }
                    if (body.engineHours !== undefined && body.engineHours !== null && body.engineHours !== '') {
                      const h = parseFloat(body.engineHours);
                      if (!isNaN(h) && h >= 0) ev.engineHours = h;
                      // The form pre-fills a suggestion; saved untouched it is an estimate, not a reading.
                      if (ev.engineHours !== undefined && body.engineHoursEst) ev.engineHoursEst = true;
                    }
                  }
                  ef.manualEvents.push(ev);
                  ef.manualEvents.sort((a, b) => (a.time || '').localeCompare(b.time || ''));
                  writeEventsFile(baseFn, ef);
                  publishNotification(ev);
                  res.end(JSON.stringify({ ok: true, event: ev }));
                } else if (body.action === 'note') {
                  // Add/edit note on event: {action:'note', type, time, detail, note}
                  const key = `${body.type}:${body.time}:${body.detail||''}`;
                  if (body.note && body.note.trim()) {
                    ef.notes[key] = String(body.note).substring(0, 1000);
                  } else {
                    delete ef.notes[key];
                  }
                  // An automatic event ('@detailKey') may still carry a note saved under the old
                  // translated-text key (see noteKeysFor). Remove those too, otherwise a deleted or
                  // replaced note would keep coming back through the old key.
                  if (typeof body.detail === 'string' && body.detail[0] === '@' && statsAreWarm(fp)) {
                    try {
                      const st = getCachedStats(fp);
                      const target = st && st.events.find(e => e.type === body.type && e.time === body.time &&
                        e.detailKey === body.detail.slice(1));
                      if (target) for (const k of noteKeysFor(target).slice(1)) delete ef.notes[k];
                    } catch (e) { /* the note itself is saved; stale keys are harmless */ }
                  }
                  writeEventsFile(baseFn, ef);
                  res.end(JSON.stringify({ ok: true, key }));
                } else if (body.action === 'delete') {
                  // Delete manual event: {action:'delete', type, time}
                  const idx = ef.manualEvents.findIndex(e => e.type === body.type && e.time === body.time);
                  if (idx >= 0) {
                    ef.manualEvents.splice(idx, 1);
                    writeEventsFile(baseFn, ef);
                    res.end(JSON.stringify({ ok: true, deleted: true }));
                  } else {
                    res.writeHead(404); res.end(JSON.stringify({ error: 'Event not found' }));
                  }
                } else if (body.action === 'engineReading') {
                  // Hour-meter reading placed on an automatically detected engine event:
                  // {action:'engineReading', time, hours}  (hours empty/null removes it)
                  if (!body.time || isNaN(new Date(body.time).getTime())) {
                    res.writeHead(400); res.end(JSON.stringify({ error: 'time required' })); return;
                  }
                  if (!ef.engineReadings) ef.engineReadings = {};
                  const hv = (body.hours === null || body.hours === undefined || body.hours === '') ? null : parseFloat(body.hours);
                  if (hv === null) delete ef.engineReadings[body.time];
                  else if (!isNaN(hv) && hv >= 0) ef.engineReadings[body.time] = hv;
                  else { res.writeHead(400); res.end(JSON.stringify({ error: 'invalid hours' })); return; }
                  if (!Object.keys(ef.engineReadings).length) delete ef.engineReadings;
                  writeEventsFile(baseFn, ef);
                  res.end(JSON.stringify({ ok: true, totalHours: getTotalEngineHours() }));
                } else if (body.action === 'lognote') {
                  // Day-log note: {action:'lognote', text}
                  if (body.text && body.text.trim()) {
                    ef.logNote = String(body.text).substring(0, 2000);
                  } else {
                    delete ef.logNote;
                  }
                  writeEventsFile(baseFn, ef);
                  res.end(JSON.stringify({ ok: true }));
                } else if (body.action === 'setCrew') {
                  // Crew aboard for this day's log: {action:'setCrew', ids:[...]}
                  // References crew.json member IDs — lets someone who joined
                  // partway through a multi-day voyage be marked present only
                  // from the day they actually boarded, since each day is its
                  // own log file in this plugin.
                  const ids = Array.isArray(body.ids)
                    ? body.ids.filter(id => typeof id === 'string').slice(0, 50)
                    : [];
                  ef.crewOnBoard = ids;
                  writeEventsFile(baseFn, ef);
                  res.end(JSON.stringify({ ok: true, crewOnBoard: ids }));
                } else {
                  res.writeHead(400); res.end(JSON.stringify({ error: 'Unknown action' }));
                }
              }).catch(err => { app.error(`Events POST error: ${err.message}`); res.writeHead(400); res.end(JSON.stringify({ error: err.message })); });
              return;
            }
            res.writeHead(405); res.end(JSON.stringify({ error: 'Method not allowed' })); return;
          }

          if (action === 'weather') {
            const st = getCachedStats(fp);
            if (!st.weatherIntervals || !st.weatherIntervals.length || !st.startTime) {
              res.end(JSON.stringify([])); return;
            }
            const dateStr = st.startTime.split('T')[0];
            fetchWeather(st.weatherIntervals, dateStr)
              .then(data => { res.end(JSON.stringify(data)); })
              .catch(err => { res.writeHead(500); res.end(JSON.stringify({error: err.message})); });
            return;
          }
          if (action === 'polarperf') {
            // On-demand: percentage of polar target achieved for this log,
            // computed against the active (or ?combo=<name>) sail combo from
            // signalk-polar-performance. Soft dependency — always returns
            // 200 with { available:false, reason, ... } rather than an error
            // when data is missing, with a specific reason per failure mode
            // (see computePolarPerformance) so the UI — and the SignalK
            // Server Log via app.debug — show exactly what's wrong instead
            // of one vague combined message.
            const comboParam = url.searchParams.get('combo');
            const st = getCachedStats(fp);
            if (!st) { res.writeHead(500); res.end(JSON.stringify({ available: false, reason: 'stats_unavailable' })); return; }
            computePolarPerformance(st, comboParam, baseFn).then(result => {
              setStatsCacheHeader(res, baseFn);
              if (!result.ok) { res.end(JSON.stringify(Object.assign({ available: false }, result))); return; }
              res.end(JSON.stringify(Object.assign({ available: true }, result)));
            }).catch(e => {
              res.end(JSON.stringify({ available: false, reason: 'exception', error: e.message }));
            });
            return;
          }
          if (action === 'replay') {
            // Return a time-synchronised 1Hz replay dataset for the slider.
            // All series are merged into a single array of per-second frames:
            //   [{t, sog, stw, tws, aws, twa, awa, depth, cog, lat, lon}]
            // t is epoch ms (integer, compact). Missing values are null.
            // Response is gzip-compressed JSON (Accept-Encoding: gzip supported).
            //
            // Cache: uses the series cache (same parse as /series).
            // First request: full async parse (~2-10s). Subsequent: ~50ms.

            // Check series cache first
            let replayData = null;
            const cached = getSeriesCache(fp);
            if (cached) {
              replayData = cached._replayFrames;
            }

            const buildReplayFrames = (full) => {
              // Build a time-indexed map: ms → {sog,stw,tws,aws,twa,awa,depth,cog,lat,lon}
              // Use the raw series (up to SERIES_MAX points each) and merge by nearest second
              const frameMap = new Map(); // ms → frame object

              const upsert = (ts, key, val) => {
                if (!ts || val === null || val === undefined) return;
                const ms = new Date(ts).getTime();
                const sec = Math.floor(ms / 1000) * 1000; // floor to second
                if (!frameMap.has(sec)) frameMap.set(sec, { t: sec });
                frameMap.get(sec)[key] = val;
              };

              // Push each raw series point into the frame map
              const series = [
                ['sogSeries', 'sog'], ['stwSeries', 'stw'],
                ['twsSeries', 'tws'], ['awsSeries', 'aws'],
                ['twaSeries', 'twa'], ['awaSeries', 'awa'],
                ['depthSeries', 'depth']
              ];
              for (const [seriesKey, frameKey] of series) {
                for (const pt of (full[seriesKey] || [])) {
                  upsert(pt.t, frameKey, pt.v);
                }
              }

              // Track: lat/lon/cog from track array
              for (const pt of (full.track || [])) {
                if (!pt.time) continue;
                const ms = new Date(pt.time).getTime();
                const sec = Math.floor(ms / 1000) * 1000;
                if (!frameMap.has(sec)) frameMap.set(sec, { t: sec });
                const frame = frameMap.get(sec);
                if (pt.lat !== undefined) frame.lat = pt.lat;
                if (pt.lon !== undefined) frame.lon = pt.lon;
                if (pt.cog != null) frame.cog = pt.cog;
                if (pt.sog !== null && pt.sog !== undefined && !frame.sog) frame.sog = pt.sog;
              }

              // Sort by time, return as array
              const frames = Array.from(frameMap.values())
                .sort((a, b) => a.t - b.t);

              // Forward-fill missing values
              const last = {};
              const FILL_KEYS = ['sog','stw','tws','aws','twa','awa','depth','lat','lon','cog'];
              for (const frame of frames) {
                for (const k of FILL_KEYS) {
                  if (frame[k] !== undefined) last[k] = frame[k];
                  else if (last[k] !== undefined) frame[k] = last[k];
                }
              }

              // Calculate bearing from position if COG still missing
              for (let i = 0; i < frames.length; i++) {
                if (frames[i].cog != null) continue;
                // Find next frame with different position
                for (let j = i + 1; j < Math.min(i + 10, frames.length); j++) {
                  if (!frames[j].lat || !frames[j].lon) continue;
                  if (!frames[i].lat || !frames[i].lon) break;
                  const dLat = frames[j].lat - frames[i].lat;
                  const dLon = frames[j].lon - frames[i].lon;
                  if (Math.abs(dLat) < 1e-7 && Math.abs(dLon) < 1e-7) continue;
                  const bearing = (Math.atan2(dLon * Math.cos(frames[i].lat * Math.PI / 180), dLat) * 180 / Math.PI + 360) % 360;
                  frames[i].cog = Math.round(bearing);
                  break;
                }
              }

              return {
                frames,
                startTime: full.startTime,
                endTime: full.endTime,
                totalFrames: frames.length
              };
            };

            if (replayData) {
              setStatsCacheHeader(res, baseFn);
              res.end(JSON.stringify(replayData));
              return;
            }

            // Cache cold — parse async
            parseLogFileAsync(fp, config, t, {}).then(full => {
              const replayResult = buildReplayFrames(full);
              // Store in series cache alongside other series data
              full._replayFrames = replayResult;
              setSeriesCache(fp, full);
              setStatsCacheHeader(res, baseFn);
              res.end(JSON.stringify(replayResult));
            }).catch(e => {
              res.writeHead(500);
              res.end(JSON.stringify({ error: e.message }));
            });
            return;
          }

          if (action === 'series') {
            const chartType = url.searchParams.get('type') || 'speed';
            const MAX_PTS = 1500;

            function pickSeries(raw, max) {
              if (!raw || !raw.length) return [];
              if (raw.length <= max) return raw;
              const step = raw.length / max;
              const out = [];
              for (let i = 0; i < max; i++) out.push(raw[Math.floor(i * step)]);
              return out;
            }

            function buildResponse(full, chartType) {
              let s1 = [], s2 = [], label1 = '', label2 = '', unit = '';
              switch (chartType) {
                case 'wind-speed':
                  s1 = pickSeries(full.twsSeries, MAX_PTS); s2 = pickSeries(full.awsSeries, MAX_PTS);
                  label1 = 'TWS'; label2 = 'AWS'; unit = 'kn'; break;
                case 'wind-angle':
                  s1 = pickSeries(full.twaSeries, MAX_PTS); s2 = pickSeries(full.awaSeries, MAX_PTS);
                  label1 = 'TWA'; label2 = 'AWA'; unit = '°'; break;
                case 'speed':
                  s1 = pickSeries(full.sogSeries, MAX_PTS); s2 = pickSeries(full.stwSeries, MAX_PTS);
                  label1 = 'SOG'; label2 = 'STW'; unit = 'kn'; break;
                case 'depth':
                  s1 = pickSeries(full.depthSeries, MAX_PTS);
                  label1 = 'Depth'; unit = 'm'; break;
              }
              return { chartType, s1, s2, label1, label2, unit,
                startTime: full.startTime, endTime: full.endTime };
            }

            // Use getCachedStats — series are already stored in the stats cache
            // (both memory and disk .stats.json). This avoids a full re-parse.
            // Falls back to fresh parse only if cache is cold (first request ever).
            try {
              const cached = getCachedStats(fp);
              if (cached && (cached.sogSeries || cached.twsSeries || cached.depthSeries)) {
                setStatsCacheHeader(res, baseFn);
                res.end(JSON.stringify(buildResponse(cached, chartType)));
                return;
              }
            } catch (e) { /* fall through to async parse */ }

            // Cache cold or series missing — parse async so event loop stays free
            parseLogFileAsync(fp, config, t, {}).then(full => {
              setSeriesCache(fp, full);
              setStatsCacheHeader(res, baseFn);
              res.end(JSON.stringify(buildResponse(full, chartType)));
            }).catch(e => { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); });
            return;
          }

          if (action === 'clean') {
            // Export polar-ready NMEA log: strips AIS, engine-on periods, optionally non-essential sentences.
            // ?strict=1  → keep only polar-essential sentences (RMC, MWV, VHW, VWR, HDG, HDT, VTG, GGA, XDR, RPM)
            // ?raw=1     → also strip ISO timestamp prefixes (for direct replay tools)
            const strict = url.searchParams.get('strict') === '1';
            const rawTs  = url.searchParams.get('raw')    === '1';

            // Read log content (handles .gz transparently)
            const content = readLogContent(fp);
            const ef = readEventsFile(baseFn);

            // ── Build engine-on periods from manual engine events ──────────
            // Primary: use engineState field (new format)
            // Fallback: use detail/note text matching (legacy format)
            // allowLegacyText: older events have no engineState field and are
            // identified by start/stop words in detail/note.
            const paired = pairEngineEvents(ef.manualEvents || [],
              { maxHours: 24, allowLegacyText: true });
            const enginePeriods = paired.periods.map(pd => ({
              from: new Date(pd.start), to: new Date(pd.end)
            }));
            // Engine still on at end of log → exclude to end of file
            if (paired.openSince) {
              enginePeriods.push({ from: new Date(paired.openSince), to: new Date('2099-12-31') });
            }

            // The same, across all days: a run that started the evening before ends in this log.
            try { for (const w of engineWindows()) enginePeriods.push({ from: new Date(w.startMs), to: new Date(w.endMs) }); } catch (e) { /* timeline unavailable */ }

            // ── Essential sentence list for strict mode ────────────────────
            const POLAR_SENTENCES = ['RMC','MWV','VHW','VWR','HDG','HDT','HDM','VTG','GGA','GLL','GNS','XDR','RPM'];
            const isPolar = l => POLAR_SENTENCES.some(s => l.indexOf(s) >= 0);

            // ── Filter lines ───────────────────────────────────────────────
            const TS_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/;
            let curTime = null;
            const out = [];
            for (let line of content.split('\n')) {
              const l = line.trim();
              if (!l) continue;
              // Strip timestamp prefix to get raw NMEA sentence for analysis
              const nmea = l.replace(TS_RE, '');
              // Skip AIS sentences
              if (nmea.charAt(0) === '!' || nmea.indexOf('AIVDM') >= 0 || nmea.indexOf('AIVDO') >= 0) continue;
              // Track current time via RMC for engine period matching
              if (nmea.indexOf('RMC') >= 0) {
                const p = nmea.split(',');
                if (p.length >= 10 && p[1] && p[9] && p[1].length >= 6 && p[9].length === 6) {
                  curTime = new Date(Date.UTC(
                    parseInt(p[9].substring(4,6)) + 2000,
                    parseInt(p[9].substring(2,4)) - 1,
                    parseInt(p[9].substring(0,2)),
                    parseInt(p[1].substring(0,2)),
                    parseInt(p[1].substring(2,4)),
                    Math.floor(parseFloat(p[1].substring(4)))
                  ));
                }
              }
              // Skip engine-on periods
              if (curTime && enginePeriods.length) {
                let inEng = false;
                for (const ep of enginePeriods) {
                  if (curTime >= ep.from && curTime <= ep.to) { inEng = true; break; }
                }
                if (inEng) continue;
              }
              // Strict mode: only polar-essential sentences
              if (strict && !isPolar(nmea)) continue;
              // Output: raw NMEA or with timestamp prefix
              out.push(rawTs ? nmea : l);
            }

            const cleanContent = out.join('\n') + '\n';
            const suffix = strict ? '_polar_strict.log' : '_polar.log';
            const dlName = baseFn.replace('.log', suffix);

            // ?save=1 → save to exports/ subdirectory (read by polar plugin, separate from raw logs)
            if (url.searchParams.get('save') === '1') {
              const exportsDir = path.join(logDir, 'exports');
              if (!fs.existsSync(exportsDir)) fs.mkdirSync(exportsDir, { recursive: true });
              const savePath = path.join(exportsDir, dlName);
              try {
                fs.writeFileSync(savePath, cleanContent);
                const sizeKB = Math.round(Buffer.byteLength(cleanContent) / 1024);
                res.end(JSON.stringify({
                  ok: true, file: dlName, path: savePath,
                  kept: out.length, sizeKB
                }));
              } catch (e) {
                res.writeHead(500);
                res.end(JSON.stringify({ ok: false, error: e.message }));
              }
              return;
            }

            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Disposition': `attachment; filename="${dlName}"`,
              'Content-Length': Buffer.byteLength(cleanContent)
            });
            res.end(cleanContent); return;
          }

          if (action === 'download') {
            const raw = url.searchParams.get('raw') === '1';
            // Helper: strip ISO timestamp prefix from each line for VDR compatibility.
            // Pattern: "2026-05-30T08:00:00.000Z $GPRMC,..." → "$GPRMC,..."
            function stripTimestamps(content) {
              return content
                .split('\n')
                .map(l => l.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/, ''))
                .join('\n');
            }
            if (resolved.gz) {
              let content = readLogContent(fp);
              if (raw) content = stripTimestamps(content);
              const filename = raw ? baseFn.replace('.log', '.vdr.log') : baseFn;
              res.writeHead(200, { 'Content-Type':'application/octet-stream', 'Content-Disposition':`attachment; filename="${filename}"`, 'Content-Length': Buffer.byteLength(content) });
              res.end(content); return;
            }
            if (raw) {
              const content = stripTimestamps(fs.readFileSync(fp, 'utf8'));
              const filename = baseFn.replace('.log', '.vdr.log');
              res.writeHead(200, { 'Content-Type':'application/octet-stream', 'Content-Disposition':`attachment; filename="${filename}"`, 'Content-Length': Buffer.byteLength(content) });
              res.end(content); return;
            }
            const stat = fs.statSync(fp);
            res.writeHead(200, { 'Content-Type':'application/octet-stream', 'Content-Disposition':`attachment; filename="${baseFn}"`, 'Content-Length':stat.size });
            fs.createReadStream(fp).pipe(res); return;
          }
          const lines = parseInt(url.searchParams.get('lines')) || 0;
          const filter = url.searchParams.get('filter') || '';
          // Optimization: for .gz files with small line requests and no filter, use stats for line count
          let a, tot;
          if (resolved.gz && lines > 0 && !filter) {
            // Read last N lines — must decompress, but cache the result
            const memKey = fp + ':tail:' + lines;
            const mtime = fs.statSync(fp).mtime.getTime();
            const cached = statsCache[memKey];
            if (cached && cached.mtime === mtime) {
              a = cached.data.lines;
              tot = cached.data.tot;
            } else {
              const c = readLogContent(fp);
              const all = c.split('\n').filter(l => l.trim());
              tot = all.length;
              a = all.slice(-lines);
              storeMemCache(memKey, mtime, { lines: a, tot });
            }
          } else {
            const c = readLogContent(fp);
            a = c.split('\n').filter(l => l.trim()); tot = a.length;
            if (filter) { const fu = filter.toUpperCase(); a = a.filter(l => l.toUpperCase().includes(fu)); }
            if (lines > 0) a = a.slice(-lines);
          }
          res.end(JSON.stringify({ filename:baseFn, totalLines:tot, returnedLines:a.length, filter:filter||null, lines:a })); return;
        }
        res.writeHead(404); res.end(JSON.stringify({error:'Not found'}));
      } catch (err) { app.debug(`API error: ${err.message}`); jsonError(res, 500, err.message); }
    };

    publicServer = http.createServer(handler);
    publicServer.on('error', (err) => {
      if (err.code === 'EADDRINUSE') { app.error(`${C.APP_NAME}: port ${port} busy, trying ${port+1}`); publicServer.listen(port+1, '0.0.0.0'); }
      else { app.error(`${C.APP_NAME} API error: ${err.message}`); }
    });
    publicServer.listen(port, '0.0.0.0', () => {
      const actualPort = publicServer.address().port;
      app.debug(`${C.APP_NAME} public API on port ${actualPort}`);
      app.setPluginStatus(`Started. Public API on port ${actualPort}`);
    });
  }

  // ── Lifecycle ───────────────────────────────────────────────────
  plugin.start = function (o) {
    config = flattenConfig(o || {}); sentenceStats = {}; throttledCount = 0; dedupCount = 0;
    hasRMC = false; currentFilePart = 0; currentFileSize = 0;

    const defaultLogDir = path.join(app.getDataDirPath(), 'nmea0183-logs');

    // If a custom log directory is configured (e.g. a USB stick mount point),
    // verify its PARENT exists before trusting it — a missing parent almost
    // always means the stick isn't plugged in, not "create this for me".
    // Falling back to the default keeps logging alive instead of failing
    // silently or writing into a path that will vanish when the stick is
    // reinserted at a different mount point.
    usbFallbackActive = false;
    if (config.logDirectory) {
      const parent = path.dirname(config.logDirectory);
      if (fs.existsSync(parent)) {
        logDir = config.logDirectory;
      } else {
        logDir = defaultLogDir;
        usbFallbackActive = true;
        app.setPluginError(
          `Configured log directory "${config.logDirectory}" is unavailable ` +
          `(parent path missing — is the USB stick plugged in?). ` +
          `Logging to the internal default instead: ${defaultLogDir}`
        );
      }
    } else {
      logDir = defaultLogDir;
    }
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

    // Languages: shipped lang/*.json plus anything the user dropped in <logDir>/lang/.
    loadLanguages(path.join(logDir, 'lang'), m => app.error(m));

    // Map tiles seen with internet are kept here and served to every device, also offline.
    tileCache = createTileCache({
      dir: path.join(logDir, 'tile-cache'),
      maxMb: () => config.tileCacheMaxMb,
      userAgent: 'signalk-flemishbend-logbook/' + (PKG_VERSION || '') + ' (legacy-compatible SignalK plugin; private boat logbook)',
      log: m => app.debug(m)
    });
    tileCache.start();

    // Automatic back-up of the hand-typed data (every backupAutoDays, default 7; 0 = off).
    if (backupTimer) clearInterval(backupTimer);
    setTimeout(() => { runAutoBackup(false).catch(e => app.debug('auto back-up: ' + e.message)); }, 120000).unref();
    backupTimer = setInterval(() => { runAutoBackup(false).catch(e => app.debug('auto back-up: ' + e.message)); }, 6 * 3600000);
    backupTimer.unref();

    // Choose input source
    if (config.inputSource === 'signalk') {
      startDeltaInput();
      app.debug('Input source: SignalK delta stream');
    } else {
      app.on('nmea0183', handleSentence);
      unsubscribe = () => app.removeListener('nmea0183', handleSentence);
      app.debug('Input source: NMEA0183 direct');
    }

    statusInterval = setInterval(updateStatus, 10000);
    cleanupInterval = setInterval(cleanupThrottleMap, 60000);
    // Compress old logs on start and every 6 hours
    if ((config.compressAfterDays || 7) > 0) {
      setTimeout(compressOldLogs, 30000); // 30s after start
      compressInterval = setInterval(compressOldLogs, 6 * 3600000);
    }
    startPublicServer(config.apiPort || 3033);

    // Background pre-warming of stats cache (5-10 most recent logs)
    // Runs after startup is complete; uses setImmediate chain to yield between files.
    setTimeout(() => prewarmStatsCache(), 60000); // 1 min after start
    setTimeout(fillEngineIndex, 20000);           // engine runs of existing stats caches
    engineAutoIndex = null; invalidateEngineHoursCache();
  };

  /**
   * Background-warm the stats cache for recent logs.
   * Uses parseLogFileAsync so the event loop stays free.
   * Processes files sequentially with a 500ms pause between each
   * to avoid SD card thrashing at startup.
   */
  function prewarmStatsCache() {
    if (!logDir || !fs.existsSync(logDir)) return;
    const files = fs.readdirSync(logDir)
      .filter(f => f.startsWith('nmea0183_') && (f.endsWith('.log') || f.endsWith('.log.gz')))
      .sort().reverse()
      .slice(0, 14); // Most recent 14 logs (~2 weeks)
    let idx = 0;
    function next() {
      if (idx >= files.length) return;
      const fn = files[idx++];
      const fp = path.join(logDir, fn);
      const isLive = currentLogDate && fn.includes(currentLogDate);
      if (isLive) { setTimeout(next, 100); return; } // skip live log
      // Already cached (newer than the log, current schema) → skip
      if (diskStatsFresh(fp)) { setImmediate(next); return; }
      // Build async, then wait 500ms before next to avoid SD card saturation
      parseLogFileAsync(fp, config, t, cacheParseOpts()).then(data => {
        try {
          writeDiskStats(fp, data);
          const memKey = `${fp}:${fs.statSync(fp).mtimeMs}`;
          statsCache[memKey] = { data, time: Date.now() };
          app.debug(`Pre-warmed: ${fn}`);
        } catch (e) { app.debug(`Pre-warm write error ${fn}: ${e.message}`); }
        setTimeout(next, 500); // pace SD card writes
      }).catch(e => {
        app.debug(`Pre-warm failed ${fn}: ${e.message}`);
        setTimeout(next, 500);
      });
    }
    // Start after 10s so SignalK fully initialises first
    setTimeout(next, 10000);
  }
  plugin.stop = function () {
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
    if (cleanupInterval) { clearInterval(cleanupInterval); cleanupInterval = null; }
    if (compressInterval) { clearInterval(compressInterval); compressInterval = null; }
    if (currentWriteStream) {
      // Build stats cache for the current log before closing
      if (currentLogDate) {
        const suffix = currentFilePart > 0 ? `_part${currentFilePart}` : '';
        buildStatsCacheInBackground(`nmea0183_${currentLogDate}${suffix}.log`);
      }
      currentWriteStream.end(); currentWriteStream = null; currentLogDate = null;
    }
    if (tileCache) { tileCache.stop(); tileCache = null; }
    if (backupTimer) { clearInterval(backupTimer); backupTimer = null; }
    if (publicServer) { publicServer.close(); publicServer = null; }
    sentenceStats = {}; Object.keys(aisLastSeen).forEach(k => delete aisLastSeen[k]);
    Object.keys(statsCache).forEach(k => delete statsCache[k]);
  };

  plugin.registerWithRouter = function (router) {
    // Serve icon through SignalK's express router for admin UI
    router.get('/public/icon.svg', (req, res) => {
      const iconFile = path.join(__dirname, 'public', 'icon.svg');
      if (fs.existsSync(iconFile)) {
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'public, max-age=604800');
        fs.createReadStream(iconFile).pipe(res);
      } else { res.status(404).end(); }
    });

    // Mirror read-only API endpoints through SignalK's authenticated router
    // These complement the public API on :3033 (which has no auth)
    router.get('/api/stats', (req, res) => {
      res.json({
        logDirectory: logDir,
        configuredLogDirectory: config.logDirectory || null,
        usbFallbackActive: usbFallbackActive,
        language: lang(),
        displayTitle: appTitle(),
        inputSource: config.inputSource || 'nmea0183',
        currentLogFile: currentLogDate ? `nmea0183_${currentLogDate}${currentFilePart > 0 ? '_part' + currentFilePart : ''}.log` : null,
        isLive: lastSentenceTime > 0 && (Date.now() - lastSentenceTime) < C.LIVE_TIMEOUT_MS,
        lastActivity: lastSentenceTime > 0 ? new Date(lastSentenceTime).toISOString() : null
      });
    });

    router.get('/api/logs', (req, res) => {
      if (!logDir || !fs.existsSync(logDir)) { res.json([]); return; }
      const files = fs.readdirSync(logDir)
        .filter(f => f.startsWith('nmea0183_') && (f.endsWith('.log') || f.endsWith('.log.gz')))
        .sort().reverse().map(f => {
          const s = fs.statSync(path.join(logDir, f));
          const baseName = f.endsWith('.gz') ? f.slice(0, -3) : f;
          return { name: baseName, date: baseName.replace('nmea0183_', '').replace(/_part\d+/, '').replace('.log', ''), size: s.size, gz: f.endsWith('.gz'), activity: dayActivity(baseName), meta: dayMeta(baseName) };
        });
      res.json(files);
    });

    router.get('/api/logs/:fn/stats', (req, res) => {
      const fn = validFn(req.params.fn);
      if (!fn) return res.status(400).json({ error: 'Invalid' });
      const resolved = resolveLog(fn);
      if (!resolved) return res.status(404).json({ error: 'Not found' });
      getCachedStatsAsync(resolved.path).then(st => {
        if (!st) return res.status(500).json({ error: 'Parse failed' });
        const baseFn = fn.endsWith('.gz') ? fn.slice(0, -3) : fn;
        st.filename = baseFn;
        setLogDate(st, resolved.path);
        mergeManualEvents(st, baseFn);
        res.json(st);
      }).catch(e => res.status(500).json({ error: e.message }));
    });

    router.get('/api/engine', (req, res) => {
      const eng = readEngine();
      eng.totalHours = getTotalEngineHours();
      try {
        const tankPath = eng.config.tankSensorPath || 'tanks.fuel.0.currentLevel';
        const tankVal = app.getSelfPath(tankPath);
        eng.tankLevel = (tankVal && tankVal.value !== undefined) ? tankVal.value : null;
      } catch (e) { eng.tankLevel = null; }
      res.json(eng);
    });

    router.get('/api/power', (req, res) => {
      const paths = {
        'electrical.batteries.0.voltage': 'voltage',
        'electrical.batteries.0.current': 'current',
        'electrical.batteries.0.capacity.stateOfCharge': 'soc',
        'electrical.batteries.0.temperature': 'batteryTemp',
        'electrical.batteries.1.voltage': 'voltage2',
        'electrical.batteries.1.current': 'current2',
        'electrical.chargers.0.current': 'chargerCurrent',
        'electrical.alternators.0.current': 'alternatorCurrent',
        'electrical.solar.0.current': 'solarCurrent',
        'electrical.solar.0.voltage': 'solarVoltage'
      };
      const data = {};
      for (const [skPath, key] of Object.entries(paths)) {
        try { const val = app.getSelfPath(skPath); data[key] = (val && val.value !== undefined) ? val.value : null; }
        catch (e) { data[key] = null; }
      }
      if (data.soc !== null) data.soc = Math.round(data.soc * 100);
      if (data.batteryTemp !== null) data.batteryTemp = Math.round((data.batteryTemp - 273.15) * 10) / 10;
      if (data.voltage !== null && data.current !== null) data.watts = Math.round(data.voltage * data.current);
      res.json(data);
    });

    // Authenticated delete through SignalK router
    router.delete('/api/logs/:fn', (req, res) => {
      const fn = validFn(req.params.fn);
      if (!fn) return res.status(400).json({ error: 'Invalid' });
      const fp = path.join(logDir, fn);
      if (!fs.existsSync(fp)) return res.status(404).json({ error: 'Not found' });
      try { fs.unlinkSync(fp); res.json({ deleted: fn }); }
      catch (e) { res.status(500).json({ error: e.message }); }
    });
  };
  plugin.getOpenApi = () => ({});

  // ── Schema ──────────────────────────────────────────────────────

  /** Flatten nested config objects to flat keys for backward compat. */
  function flattenConfig(obj) {
    const flat = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        Object.assign(flat, flattenConfig(v));
      } else {
        flat[k] = v;
      }
    }
    return flat;
  }

  plugin.schema = function () {
    const sentenceGroups = {
      nav:['GGA','GLL','RMC','RMB','VTG','GSA','GSV','ZDA','GNS'],
      compass:['HDG','HDM','HDT'], wind:['MWV','MWD','VWR'],
      depth:['DBT','DBS','DBK','DPT'], speed:['VHW'],
      wpt:['APB','BOD','BWC','BWR','RTE','WPL','XTE','XDR'],
      ap:['RSA','RPM'], env:['MTW','MTA','MMB','MDA'],
      ais:['VDM','VDO'], misc:['TXT','TTM','TLL']
    };

    // Build sentence toggle properties per group
    function sentenceProps(types) {
      const props = {};
      for (const st of types) {
        props[`log_${st}`] = { type:'boolean', title:`${st} – ${SENTENCE_TYPES[st]}`, default:true };
      }
      return { type:'object', properties: props };
    }


    return {
      type:'object', title:C.APP_NAME,
      description:'Public API on separate port (default 3033). Delete requires SignalK login.',
      properties: {
        inputSource: { type:'string', title:'Input Source', description:'NMEA0183: log raw sentences. SignalK: log from SignalK data model (works with NMEA2000, etc.)', default:'nmea0183', enum:['nmea0183','signalk'], enumNames:['NMEA0183 (direct)','SignalK (universal)'] },
        deltaIntervalSec: { type:'number', title:'SignalK Sample Interval (sec)', description:'How often to write sentences from SignalK data. Only used in SignalK mode. Default: 10', default:10 },
        displayTitle: { type:'string', title:'Display Title', description:'Shown in the header. Default: ' + C.APP_TITLE_DEFAULT, default: C.APP_TITLE_DEFAULT },
        logDirectory: { type:'string', title:'Log Directory', description:'Leave empty for default.', default:'' },
        apiPort: { type:'number', title:'Public API Port', description:'Default: 3033', default:3033 },
        includeTimestamp: { type:'boolean', title:'Include ISO Timestamp prefix on each line', description:'Recommended: ON. Prepends each logged sentence with an ISO timestamp (e.g. "2026-05-30T12:34:56.789Z $GPRMC,..."). Required for accurate analysis when GPS sentences are absent. Disable only if you need pure NMEA0183 output and accept loss of timing info.', default:true },

        throttle: { type:'object', title:'Throttle & Dedup', properties: {
          aisThrottleSec: { type:'number', title:'AIS Throttle (VDM)', description:'Max 1 msg per MMSI per X sec. 0 = off. Default: 30', default:30 },
          gpsDedupRMC: { type:'boolean', title:'GPS Dedup: skip GGA/GLL when RMC available', description:'Also throttles VDO to heartbeat interval.', default:true },
          vdoHeartbeatSec: { type:'number', title:'VDO Heartbeat (sec)', description:'When dedup on: 1 VDO per X sec. 0 = skip all. Default: 180', default:180 }
        }},

        fileManagement: { type:'object', title:'File Management', properties: {
          maxFileSizeMB: { type:'number', title:'Max File Size (MB)', description:'New part file when exceeded. 0 = unlimited. Default: 250', default:250 },
          movingSogThresholdKn: { type:'number', title:'Moving Speed Threshold (kn)', description:'SOG below this value is considered "not moving" and excluded from average speed (e.g. at anchor, in marina). Default: 0.5', default:0.5 },
          vdoFallbackSec: { type:'number', title:'AIVDO fallback threshold (s)', description:'Use own-vessel AIS (VDO) position as track fallback when no RMC received for this many seconds. Requires includeTimestamp ON. Class B AIS transmits every 30s. Default: 60. Set 0 to disable.', default:60 },
          backupAutoDays: { type:'number', title:'Automatic back-up (days)', description:'Back-up of everything typed in by hand (events, notes, engine data, places, crew, settings) every N days. 0 = off. Default: 7', default:7 },
          backupDirectory: { type:'string', title:'Extra back-up folder (USB stick)', description:'Optional. Back-ups are also copied here, for example /media/usb/sailing-backups. Leave empty to keep them on the Pi only. If the stick is not plugged in, the copy is skipped.', default:'' },
          tileCacheMaxMb: { type:'number', title:'Map tile cache (MB)', description:'Maximum disk space for cached map tiles (OpenStreetMap, OpenSeaMap). Oldest tiles are removed first. Minimum 50. Default: 500', default:500 },
          compressAfterDays: { type:'number', title:'Compress logs after (days)', description:'Gzip logs older than N days. 0 = disabled. Default: 7', default:7 },
          autoTrashDays: { type:'number', title:'Auto-empty trash after (days)', description:'Permanently delete trashed logs after N days. 0 = disabled. Default: 30', default:30 }
        }},

        events: { type:'object', title:'Events', properties: {
          evCourseEnabled: { type:'boolean', title:'Detect course changes', default:true },
          evCourseDeg: { type:'number', title:'Course change threshold (°)', description:'Default: 30', default:30 },
          evWindEnabled: { type:'boolean', title:'Detect wind speed changes', default:true },
          evWindKn: { type:'number', title:'Wind change threshold (kn)', description:'Default: 5', default:5 },
          evEngineEnabled: { type:'boolean', title:'Detect engine start/stop', default:true },
          evEngineRpmThreshold: { type:'number', title:'Engine RPM threshold', description:'RPM below this = engine off. Default: 100', default:100 },
          evBatteryEnabled: { type:'boolean', title:'Detect low battery voltage', default:true },
          evBatteryLowV: { type:'number', title:'Battery low voltage (V)', description:'Event when voltage drops below. Default: 12.0', default:12.0 }
        }},

        sentenceFilter: { type:'object', title:'Sentence Filter', properties: {
          logAllSentences: { type:'boolean', title:'Log ALL (override)', default:false },
          logUnknownSentences: { type:'boolean', title:'Log Unknown Types', default:true }
        }},

        sentencesNav:      Object.assign(sentenceProps(sentenceGroups.nav), { title:'Navigation' }),
        sentencesCompass:   Object.assign(sentenceProps(sentenceGroups.compass), { title:'Compass' }),
        sentencesWind:      Object.assign(sentenceProps(sentenceGroups.wind), { title:'Wind' }),
        sentencesDepth:     Object.assign(sentenceProps(sentenceGroups.depth), { title:'Depth' }),
        sentencesSpeed:     Object.assign(sentenceProps(sentenceGroups.speed), { title:'Speed' }),
        sentencesWptRoute:  Object.assign(sentenceProps([...sentenceGroups.wpt, ...sentenceGroups.ap]), { title:'WPT / Route / AP' }),
        sentencesEnv:       Object.assign(sentenceProps(sentenceGroups.env), { title:'Environment' }),
        sentencesAIS:       Object.assign(sentenceProps(sentenceGroups.ais), { title:'AIS' }),
        sentencesMisc:      Object.assign(sentenceProps(sentenceGroups.misc), { title:'Misc' })
      }
    };
  };

  return plugin;
};
