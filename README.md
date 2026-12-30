# signalk-flemishbend-logbook

*(npm package: `signalk-flemishbend-logbook`)*

Fork created to improve the current version. I sail a catamaran so need logging for 2 engines, multiple tanks, 4 battery banks, etc. Will try to extend the existing code to accommodate for that.

**My own Automatic sailing log and analysis for Signal K.** Logs NMEA0183 data and turns it into GPS tracks, voyages, events, anchoring and mooring, named places, crew, engine hours and maintenance, weather, replay, tack/gybe and polar performance analysis, with GPX/CSV/PDF export, back-up and full offline use.

A complete sailing logbook as a SignalK plugin. It runs on a Raspberry Pi and is used as a mobile-first web app (PWA) from any phone, tablet or laptop on the boat's network.

> Existing installations keep their legacy data directory and storage format unchanged. This package uses the plugin id `signalk-flemishbend-logbook` and remains compatible with `signalk-nmea0183-logger` configuration and log data.

## Features

### Logging
- Raw NMEA0183 sentence logging with timestamps, one file per day (new part when a file gets too large)
- Choose which sentence types are logged; AIS throttling per vessel and GPS de-duplication keep files small
- NMEA XOR checksum validation
- Older logs are compressed automatically; deleted logs go to a trash that empties itself after a set time
- Two input modes: **NMEA0183 direct** (TCP/serial/UDP sentences) or **SignalK universal** (subscribes to SignalK paths and generates sentences, for NMEA2000-only boats)
- Log directory can be on a USB stick; if the stick is missing the plugin falls back to the internal disk instead of failing

### Tracks, trips and voyages
- GPS track with SOG/COG, distance, duration, average and maximum speed
- Map with the track, event markers and OpenSeaMap overlay; track replay on the map with a slider
- Depth tracking with the shallowest point marked; own-vessel AIS (VDO) as track fallback when the GPS drops out
- Time breakdown per day: sailing, at anchor, moored
- **Voyages**: group logs into voyages (or let the plugin detect them), combined statistics, per-day breakdown with best distance/speed, voyage notes
- Season overview with totals (days, distance, engine hours)

### Anchoring, mooring and places
- **Stationary stretches** (over 30 minutes, under 0.5 kn, within 50 m) are classified from the heading data: **moored** (the bow hardly turns), **at anchor** (the boat swings), or just stationary when there is no heading data. Short bursts of speed do not end a stretch, and drifting only counts as distance when it is real
- **Named places**: a built-in harbour list (NL/BE/DE/UK, several points per harbour where needed) names the place automatically ("Moored at Marken"); tap the 📍 to name your own place or rename one. Your own places win over the harbour list
- **Harbour arrival/departure** events from the track's start and end position
- **A stop at the end of a log** in a known harbour or place counts as moored there even when it is shorter than 30 minutes
- Places are interpreted when shown, so naming a place updates every past log at once, without recalculating anything

### Wind, weather and sailing performance
- True and apparent wind speed and angle, with tack and gybe detection (tack detection is reliable on clear upwind legs; gybe detection is approximate)
- Automatic weather and sea state from Open-Meteo, per hour at the GPS position, with measured versus forecast comparison
- Suspect sail reductions: SOG dropped more than 30% while the wind stayed constant
- **Polar performance** against the polar tables of the separate `signalk-polar-performance` plugin (read from disk, no network needed). Time under engine, also across midnight, is excluded
- Download for polar tools without AIS and engine periods, optionally limited to the polar-essential sentences

### Engine, fuel and maintenance
- Engine start/stop detected from the RPM sensor, plus manual start/stop events
- **One engine timeline** for both sources: hour-meter value at every start and stop, proposed (estimated, `~`) or typed in (verified, `✓`); the Engine and Maintenance tabs continue from the last reading you entered. Runs shorter than a minute are treated as sensor noise
- Runs over midnight stay one run, and an engine start that never got a stop is flagged at the top of the Engine tab with a field to log the missing stop (see *Engine hours across midnight*)
- Motor versus sailing distance per trip; fuel use per nautical mile
- Fuel log with cost per litre and per fill, average consumption (full tank to full tank), range from the SignalK tank sensor
- Maintenance schedule with hours-based and month-based intervals, progress bars (OK / due / overdue), 24 categories in 6 groups, full editing of records and fuel entries
- Engine temperature and hour-meter (runtime) readings from the engine when available

### Electrical
- Live battery voltage, current and state of charge from SignalK, two banks (house and start)
- Charger, alternator and solar current; daily Ah consumed

### Events, notes and crew
- Automatic events: course changes, wind shifts, engine on/off, low battery, anchoring and mooring, harbours, sail reductions; thresholds are configurable
- Manual events: hazards, sightings, VHF, engine, notes; DSC calls (distress, urgency, safety, routine) with position
- Day notes, voyage notes and notes on any event; edit and delete everything
- Crew list with role (skipper, mate, crew, guest), certificates and date range; crew is shown in the day reports

### Reports and export
- Automatic **day report** (markdown): route, conditions, engine, events, crew
- GPX (optionally with AIS tracks and events) and CSV export for days and voyages; print-optimized pages and PDF for a paper logbook
- Sentence coverage per log, to see what your instruments deliver

### AIS and DSC
- AIS vessel tracking (VDM/VDO) with per-vessel throttling; hybrid mode adds SignalK vessels (for NMEA2000 boats via `$SKAIS`)

### Offline, back-up and speed
- Works **without internet**: the app is a PWA, Leaflet is served by the plugin, and map tiles viewed once are stored on the Pi and shared with every device (see *Map tiles and offline use*)
- **Back-up and restore** of everything you typed in, automatic and optionally to a USB stick, with an option to download a ZIP that includes all logs (see *Back-up*)
- Three-layer statistics cache (memory, disk, parse) with background building; "Build stats cache" in Settings prepares all logs for instant loading
- Light and dark theme (high contrast for sunlight), compact view, units per device (knots/km/h/m/s, nm/km, m/ft/fathom, °C/°F, wind in kn, m/s or Beaufort, hPa/inHg), timezone choice
- Per-device language and number format (decimal comma in Dutch); languages are JSON files anyone can add (see *Adding a language*)
- SignalK integration: events published to `notifications.plugins.signalk-flemishbend-logbook.*` and legacy `notifications.plugins.nmea0183-logger.*`, trip statistics published to the SignalK data model, public API on its own port plus an authenticated router API

## Language

Language is a per-device setting in the web app (Settings → Language). It is not part of Plugin Config. English and Nederlands are included; more can be added without touching code (below).

Logged events are stored language-neutral and translated when they are shown, so a phone and a tablet can use different languages on the same logbook, and changing language never requires rebuilding anything. A device that has never picked a language follows the server default, which is the language last chosen in the web app. That default is also used for text that has no reader: SignalK notifications, and reports or exports requested without `?lang=xx`.

### Adding a language

Every text lives in `lang/<code>.json`. Copy `lang/en.json` to `lang/<code>.json` (or put it in `lang/` inside your log directory, where it survives plugin updates), translate the values, keep placeholders like `{0}`, and restart SignalK. Missing keys fall back to English. `npm run check-lang` lists missing keys. Numbers follow the language: a Dutch interface writes 12,3 where an English one writes 12.3 (set `_locale` in the file to choose the convention). See `lang/README.md`.

## Map tiles and offline use

The app loads map tiles through the plugin (`/tiles/osm/…`, `/tiles/seamark/…`). A tile that was viewed once with internet is stored in `<log directory>/tile-cache/` and served to every device on the boat afterwards, also without internet. Nothing is downloaded in bulk: only the tiles somebody looks at, at most two requests at a time, with an identifying User-Agent, as the OpenStreetMap tile usage policy asks. Tiles older than 7 days are refreshed in the background when there is internet; the oldest tiles are removed when the cache passes the limit (plugin setting *Map tile cache*, default 500 MB). Leaflet itself is served locally from the `leaflet` npm dependency (run `npm install` in the plugin folder once).

## Back-up

Settings → Back-up. Everything typed in or set by hand (events and notes of all days, engine hours and maintenance, places, harbour additions, crew, voyages, settings) goes into one readable JSON file. The plugin makes one automatically every 7 days (plugin setting *Automatic back-up*), optionally also to a USB stick (*Extra back-up folder*). You can also back up on demand, download the file to your phone, download a ZIP that includes all logs, and restore from a saved back-up or an uploaded file. A restore first saves the current data as `pre-restore-*.json`, so it can be undone. The log files are only in the ZIP download, not in the automatic back-ups.

## Engine hours across midnight

Manual engine start/stop events are paired across days, so a start at 23:30 and a stop at 01:15 the next day is one run of 1.75 h, wherever the two events were entered (use the *+1 day* box in the event form to log a stop after midnight from the previous day's log). RPM-detected runs that a log change cut in two are joined. An engine start that never got a stop is shown at the top of the Engine tab with a field to log the missing stop; until then it adds nothing to the hours, unless the RPM sensor saw the same run.

## Analysis notes

- Tacks and gybes are detected from the apparent wind angle: a tack crosses 0° (head to wind), a gybe crosses 180° (dead downwind). A boat running dead downwind can wander across 180° without gybing, which may produce false gybes.
- Polar performance needs the separate `signalk-polar-performance` plugin. Time under engine is excluded from the comparison.
- Engine hours: the most recent hour-meter reading you enter is treated as the truth; runs without a reading are estimated from the previous reading plus run time, and runs before the first reading are estimated backwards from it.
- Track detail depends on what was recorded: a log with one position every five minutes gives straight lines between those points, and short events cannot be detected from it.

## Installation

This custom fork is not currently available by the old Appstore package name
`signalk-nmea0183-logger`, and it is not currently published in npm as
`signalk-flemishbend-logbook`. Install it directly from this GitHub repository.

### Recommended: npm install from GitHub

On the SignalK server (for example a Raspberry Pi), run:

```bash
cd ~/.signalk
npm install --omit=dev git+https://github.com/bert-MI4U/signalk-flemishbend-logbook.git#main
sudo systemctl restart signalk
```

The package folder is created at
`~/.signalk/node_modules/signalk-flemishbend-logbook`. Npm installs the
`leaflet` dependency used by the local, offline map.

To update the custom fork later:

```bash
cd ~/.signalk
npm install --omit=dev git+https://github.com/bert-MI4U/signalk-flemishbend-logbook.git#main
sudo systemctl restart signalk
```

### Alternative: clone directly

Use this when you want to work on or modify the plugin source:

```bash
mkdir -p ~/.signalk/node_modules
git clone --depth 1 https://github.com/bert-MI4U/signalk-flemishbend-logbook.git \
  ~/.signalk/node_modules/signalk-flemishbend-logbook
cd ~/.signalk/node_modules/signalk-flemishbend-logbook
npm install --omit=dev
sudo systemctl restart signalk
```

Do not copy the repository on top of an existing plugin folder. If
`signalk-flemishbend-logbook` is already present, remove or move that folder
before cloning so npm and SignalK use one consistent installation.

Once this package is published to npm, it can also be installed normally with:

```bash
cd ~/.signalk
npm install signalk-flemishbend-logbook --omit=dev
sudo systemctl restart signalk
```

## Configuration

Enable the plugin in SignalK Admin → Plugin Config → signalk-flemishbend-logbook. Access the web UI at `http://your-pi:3033`.

Key settings:
- **Input source**: NMEA0183 (direct) or SignalK (universal)
- **Public API port**: default 3033
- **Log directory**: leave empty for the default, or point to a USB stick
- **Sentence filter**: which NMEA sentence types to log
- **Throttle and de-duplication**: AIS and GPS limits to keep logs small
- **File management**: maximum file size, compression and trash periods, moving-speed threshold, map tile cache size
- **Events**: detection and thresholds for course, wind, engine (RPM threshold), battery
- **Back-up**: automatic back-up interval and an optional extra folder (USB)

Everything else (language, units, theme, timezone) is set per device in the web app under Settings.

### Historical timestamps

In **SignalK universal** input mode, an observation timestamp supplied by the Signal K delta is preserved for historical replay. This timestamp is used as the primary trackpoint time and for RMC/GPS date fields in generated NMEA sentences.

The plugin distinguishes:

- **Observation timestamp:** the timestamp attached to the Signal K value or delta. It is used for historical trackpoints and replay calculations.
- **Delta timestamp:** the timestamp supplied on a Signal K update.
- **Reception timestamp:** the local wall-clock time at which the plugin received a value. It is used only for operational timers and fallback behavior.
- **Inferred timestamp:** the reception timestamp when no valid observation or delta timestamp is available. This is marked as an inferred fallback.

Historical replay writes into a log file named from the observation date rather than the current server date. This prevents replay from overwriting the live log. If a timestamp is missing, the plugin uses reception time and logs the fallback as inferred.

## File structure

```
signalk-flemishbend-logbook/
├── index.js              Plugin lifecycle, HTTP server, APIs
├── package.json
├── lib/
│   ├── checksum.js       NMEA XOR checksum validation
│   ├── constants.js      Named constants (no magic numbers)
│   ├── parser.js         NMEA sentence parser + stats
│   ├── events.js         Event detectors (course, wind, engine, battery)
│   ├── engine.js         Engine timeline (auto + manual runs, hour meter)
│   ├── export.js         GPX + CSV export generators
│   ├── i18n.js           Language loading, tr(), number formatting
│   ├── tiles.js          Map tile cache
│   ├── backup.js         Back-up and restore
│   ├── zipstream.js      Streaming ZIP writer for the log download
│   └── weather.js        Open-Meteo weather API
├── lang/                 en.json, nl.json, README.md (one file per language)
├── scripts/check-lang.js Missing/unknown keys per language
├── public/
│   ├── app.html          HTML shell
│   ├── app.css           All styling + themes
│   ├── app.js            Frontend application
│   └── sw.js             Service worker for offline
└── test/
    ├── engine.test.js    Engine timeline, midnight crossing, open runs
    ├── parser.test.js    Parser unit tests
    └── fixtures/
```

## Data storage

Legacy installations retain data in `~/.signalk/plugin-config-data/signalk-nmea0183-logger/nmea0183-logs/`.
New installations use the package/plugin data directory `~/.signalk/plugin-config-data/signalk-flemishbend-logbook/nmea0183-logs/`.
The `nmea0183-*` filenames and JSON sidecars are preserved in both cases:

| File | Content |
|---|---|
| `nmea0183_YYYY-MM-DD.log` | Raw NMEA sentences with timestamps |
| `nmea0183_YYYY-MM-DD.log.gz` | Compressed older logs |
| `nmea0183_YYYY-MM-DD.stats.json` | Cached parse results |
| `nmea0183_YYYY-MM-DD.events.json` | Manual events and notes |
| `voyages.json` | Voyage definitions |
| `engine.json` | Engine, fuel, maintenance data |
| `engine-auto-runs.json` | Index of RPM-detected engine runs (rebuilt automatically) |
| `crew.json` | Crew list |
| `places.json` | Named places |
| `harbors.json` | Harbor database (optional override; uses built-in defaults if absent) |
| `tile-cache/` | Cached map tiles |
| `backups/` | Saved back-ups (`backup-*.json`, `pre-restore-*.json`) |
| `lang/` | Your own language files (optional) |

## API

### Public API (port 3033, no auth)
| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/stats` | Plugin status |
| GET | `/api/logs` | List log files |
| GET | `/api/logs/:fn/stats` | Parsed statistics |
| GET | `/api/logs/:fn/weather` | Weather data |
| GET | `/api/logs/:fn/gpx` | GPX export |
| GET | `/api/logs/:fn/csv` | CSV export |
| GET | `/api/logs/:fn/report` | Day report (markdown) |
| GET | `/api/engine` | Engine, fuel, maintenance, open runs |
| GET | `/api/engine/meter?at=` | Hour meter at a moment |
| GET | `/api/power` | Live electrical data |
| GET | `/api/crew` | Crew list |
| GET | `/api/voyages` | Voyages |
| GET | `/api/places` | Named places |
| GET | `/api/lang`, `/api/lang/:code` | Languages and texts |
| GET | `/api/tiles/status` | Map tile cache size |
| GET | `/tiles/osm/{z}/{x}/{y}.png`, `/tiles/seamark/…` | Cached map tiles |
| GET | `/api/backup/status`, `/api/backup/download[?logs=1]` | Back-up list and download |
| POST | `/api/logs/:fn/events` | Add/edit/delete events |
| POST | `/api/engine` | Engine/fuel/maintenance CRUD |
| POST | `/api/crew` | Crew CRUD |
| POST | `/api/places` | Name, rename or remove a place |
| POST | `/api/backup/save`, `/api/backup/restore` | Make or restore a back-up |

### SignalK router (authenticated)
Read-only endpoints are available at `/plugins/signalk-flemishbend-logbook/api/...`.
The legacy `/plugins/signalk-nmea0183-logger/api/...` router path may remain available while migrating an existing installation.

## Roadmap

Ideas under consideration, not promises:

- A "Places" tab with visits, hours and nights per place
- A PIN or read-only mode before the app is opened to the internet
- Maintenance-due notifications through SignalK
- Tide and current in the weather intervals
- GPX import and a voyage comparison view
- Hysteresis for gybe detection (minimum duration, maximum turn rate)
- Progress indicator while caches rebuild in the background
- Storm warnings from the barometer trend; photo logging; checklists; anchor alarm; multi-boat profiles

## Running tests

```bash
npm test
```

Requires Node.js 22+ (built-in test runner). `npm run check-lang` checks the language files.

## License

MIT

## Author

TinkerSailor
