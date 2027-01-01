'use strict';

/** Named constants — no more magic numbers */

// Product naming — single source of truth.
//   APP_NAME            appstore / Plugin Config name (also package.json signalk.displayName)
//   APP_TITLE_DEFAULT   short header title (must fit the phone header next to the buttons)
//   LEGACY_APP_TITLES   earlier defaults. Plugin Config saves the schema default into the
//                       config file, so existing installs still carry the old title; those
//                       are treated as "not customised" and get the new default.
// Log folder, file names and JSON sidecars are intentionally not renamed. The plugin id did
// change, so LEGACY_PLUGIN_ID locates the data directory of earlier installations.
const LEGACY_PLUGIN_ID = 'signalk-nmea0183-logger';
const APP_NAME = 'signalk-flemishbend-logbook';
const APP_TITLE_DEFAULT = 'signalk-flemishbend-logbook';
const LEGACY_APP_TITLES = [
  'NMEA0183 Logger',
  'Sailing Log',
  'Sailing Log & Analysis',
  'Sailing Log & Analysis (BvH)'
];

// Version of the cached stats (.stats.json) layout. Bump it whenever parser output
// changes shape or meaning; caches with another version count as stale and are rebuilt
// automatically, so nobody has to delete .stats.json files by hand after an update.
//   2: events carry language-neutral detailKey/detailArgs instead of translated text
//   3: distance ignores GPS wander while lying still; stationary stretches are classified
//      (anchorKind: anchor / moored / stationary) and no longer split by short bursts of speed
//   4: harbour list corrected and extended with several points per place (harbour events change)
//   5: wind direction (twdAvgDeg, measuredTWD) and MWD wind speed in chart / weather table
const STATS_SCHEMA_VERSION = 5;

// Cache
const STATS_CACHE_MAX = 100;          // max entries in memory cache
const STATS_CACHE_EVICT_PCT = 0.2;    // evict 20% when full
const SEASON_CACHE_TTL = 300000;      // 5 minutes
const ENGINE_HOURS_TTL = 120000;      // 2 minutes

// LIVE detection
const LIVE_TIMEOUT_MS = 60000;        // 60 seconds without data = not live

// Timers
const STATUS_INTERVAL_MS = 10000;     // plugin status update
const CLEANUP_INTERVAL_MS = 60000;    // throttle map cleanup
const COMPRESS_INTERVAL_MS = 6 * 3600000; // 6 hours
const COMPRESS_DELAY_MS = 30000;      // 30s after start

// Delta engine
const DELTA_DEFAULT_INTERVAL_SEC = 10;
const AIS_POLL_MIN_MS = 10000;        // minimum AIS vessel poll interval

// Track display
const TRACK_MAX_POINTS = 2000;        // downsample target for display
const SERIES_MAX_POINTS = 300;        // downsample target for mini-chart series

// Unit conversions
const R2D = 180 / Math.PI;
const MS2KN = 1.94384;
const K2C = -273.15;
const PA2MBAR = 0.01;
const NM_EARTH_RADIUS = 3440.065;

// HTTP
const DEFAULT_API_PORT = 3033;
const MAX_BODY_SIZE = 1e6;            // 1MB max POST body

// Sentence types (for filter UI and status display)
const SENTENCE_TYPES = {
  GGA:'GPS Fix', GLL:'Geo Position', RMC:'Rec Min Nav', RMB:'Rec Min Nav WPT',
  VTG:'Track/Speed', GSA:'GPS DOP', GSV:'Satellites', ZDA:'Time/Date', GNS:'GNSS Fix',
  HDG:'Heading Dev Var', HDM:'Heading Mag', HDT:'Heading True',
  MWV:'Wind Speed/Angle', MWD:'Wind Dir/Speed', VWR:'Relative Wind',
  DBT:'Depth Transducer', DBS:'Depth Surface', DBK:'Depth Keel', DPT:'Depth',
  VHW:'Water Speed', VLW:'Trip Log', APB:'Autopilot B', BOD:'Bearing Orig-Dest',
  BWC:'Bearing Dist WPT', BWR:'Bearing Dist Rhumb', RTE:'Routes', WPL:'Waypoint',
  XTE:'Cross Track', XDR:'Transducer', RSA:'Rudder Angle', RPM:'Revolutions',
  MTW:'Water Temp', MTA:'Air Temp', MMB:'Barometer', MDA:'Meteo Composite',
  VDM:'AIS Message', VDO:'AIS Own-Vessel', SKAIS:'AIS via SignalK',
  TXT:'Text', TTM:'Tracked Target', TLL:'Target Lat/Lon'
};

module.exports = {
  STATS_SCHEMA_VERSION,
  APP_NAME, APP_TITLE_DEFAULT, LEGACY_APP_TITLES, LEGACY_PLUGIN_ID,
  STATS_CACHE_MAX, STATS_CACHE_EVICT_PCT, SEASON_CACHE_TTL, ENGINE_HOURS_TTL,
  LIVE_TIMEOUT_MS, STATUS_INTERVAL_MS, CLEANUP_INTERVAL_MS,
  COMPRESS_INTERVAL_MS, COMPRESS_DELAY_MS,
  DELTA_DEFAULT_INTERVAL_SEC, AIS_POLL_MIN_MS,
  TRACK_MAX_POINTS, SERIES_MAX_POINTS,
  R2D, MS2KN, K2C, PA2MBAR, NM_EARTH_RADIUS,
  DEFAULT_API_PORT, MAX_BODY_SIZE,
  SENTENCE_TYPES
};
