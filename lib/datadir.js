'use strict';

const fs = require('fs');
const path = require('path');
const { LEGACY_PLUGIN_ID } = require('./constants');

// Logs and hand-typed files. Caches and indexes the plugin creates by itself do not count.
const DATA_FILE = /^(nmea0183_.+|(voyages|engine|crew|places)\.json)$/;

function hasLogbookData(dir) {
  try { return fs.readdirSync(dir).some(f => DATA_FILE.test(f)); }
  catch (e) { return false; }
}

/**
 * Default log directory. Signal K derives the data directory from the plugin id,
 * so after the rename an upgraded boat's logbook sits next to ours under the old id.
 * It is used where it is (never moved or copied) as long as ours holds no data.
 * @param {string} dataDir - app.getDataDirPath()
 * @param {string} subDir - log folder inside the data directory
 */
function resolveDefaultLogDir(dataDir, subDir) {
  const own = path.join(dataDir, subDir);
  const legacy = path.join(path.dirname(dataDir), LEGACY_PLUGIN_ID, subDir);
  const legacyHasData = hasLogbookData(legacy);
  const ownHasData = hasLogbookData(own);
  return {
    dir: legacyHasData && !ownHasData ? legacy : own,
    usingLegacy: legacyHasData && !ownHasData,
    ignoredLegacyDir: legacyHasData && ownHasData ? legacy : null
  };
}

module.exports = { resolveDefaultLogDir };
