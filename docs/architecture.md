# Architecture

Technical analysis of `signalk-flemishbend-logbook`, a fork of `signalk-nmea0183-logger`: how it works today, what is still missing and the order in which it will be built.

Related documents: [configuration](configuration.md), [data formats](data-formats.md), [testing](testing.md), [migration](migration.md).

## Place in the system

| Application | Role |
|---|---|
| `fmp12-exporter` | Extracts historical data from 2K Yachting Logbook Suite exports |
| `signalk-feed` | Replays that data through Signal K, or generates log files for direct import |
| `signalk-flemishbend-logbook` | Records, processes, displays and manages the logbook (this repository) |

## Components

| Part | Responsibility |
|---|---|
| `index.js` | Plugin lifecycle, input handling, log writing, HTTP server and APIs, configuration schema |
| `lib/parser.js` | Derives tracks, events, weather intervals, engine runs, wind and electrical statistics from a log |
| `lib/timestamps.js` | Observation, delta and reception timestamps |
| `lib/datadir.js` | Chooses the default log directory, including that of the previous plugin id |
| `lib/engine.js` | Engine timeline: automatic and manual runs, hour meter |
| `lib/events.js` | Event detectors |
| `lib/weather.js` | Open-Meteo weather and marine data |
| `lib/backup.js`, `lib/zipstream.js` | Back-up, restore and log download |
| `lib/export.js` | GPX and CSV export |
| `lib/i18n.js`, `lang/` | Languages |
| `lib/tiles.js` | Map tile cache |
| `public/` | Single-page web app (PWA) |

## Data flow

```
NMEA0183 mode:  server 'nmea0183' events ─────────────┐
                                                      ├─> filter and throttle ─> daily log
SignalK mode:   self deltas ─> NMEA0183 sentences ────┘                              │
                                                                                     v
                              JSON sidecars ─> web app / API <─ .stats.json <─ lib/parser.js
```

- Storage is plain or gzipped NMEA0183 text, one file per UTC date, plus JSON sidecars. There is no database and no migration framework.
- `.stats.json` files are caches. They carry `STATS_SCHEMA_VERSION` and are rebuilt when it changes.
- Nested configuration objects are flattened at start, for backward compatibility.

### SignalK mode

- Each path is read from the server's stream bundle (`getSelfBus`), so a value arrives with its own timestamp.
- A record is triggered by a new position, at most once per sample interval of observation time. It is written after the rest of the delta has arrived.
- AIS and DSC are handled separately: raw sentences are passed through, and other vessels are polled from the data model.

## Current status

| Area | State |
|---|---|
| Rename and compatibility | Done |
| Observation timestamps in SignalK mode | Done |
| Wind over ground (TWS and TWD) | Done |
| Multiple engines | Not started |
| Multiple tanks | Not started |
| Trackpoint editing | Not started |
| Scheduled weather and sea state records | Not started |
| Picture attachments | Not started |

### Rename and compatibility

- Package name, plugin id and display names are `signalk-flemishbend-logbook`.
- Earlier default titles are replaced by the new one; a custom `displayTitle` is kept.
- Configuration keys, `nmea0183_*` file names, the `nmea0183-logs` folder and JSON sidecars are unchanged.
- Events are published under both the new and the legacy notification path.
- The logbook of the previous plugin id is used in place. See [migration](migration.md).

### Timestamps

- SignalK mode records the observation time. Reception time is used only when a value has none.
- Observation, delta and reception time are kept separately in memory; the log stores one timestamp per line.
- NMEA0183 mode stamps each line with the reception time, so replaying historical sentences this way files them under today.
- In SignalK mode, AIS and DSC sentences passed through are also stamped with the reception time.

## Remaining work

### Engines

Support is effectively single-engine: one RPM detector, input from `propulsion.0.revolutions`, output as engine 1 in `RPM`, and trip statistics published to `propulsion.0.runTime`. Data is in `engine.json` and in manual events.

Required: a configurable engine list, subscriptions per engine, separate RPM, temperature, hours and status, an engine id on events, and existing history kept as the first engine.

### Tanks

Support is single fuel tank: input from `tanks.fuel.0.currentLevel`, and one `tankCapacityLiters` and `tankSensorPath` in `engine.json`.

Required: an additive migration of `engine.json` to a tank list with type, instance, capacity and enabled flag, the old fields preserved as the first fuel tank, litres calculated from the level, and no removal of history when configuration changes.

### Trackpoints

Tracks are derived on every parse and stored in `.stats.json`. Points hold position, SOG, COG and time. Other measurements are separate series, not part of a point. There is no editing API.

Required: a persistent override file separate from the cache, an extensible point model, list, edit, save and cancel in API and UI, original values preserved, manual changes marked, and a raised `STATS_SCHEMA_VERSION`.

### Weather and sea state

Open-Meteo data is fetched per hour, on demand. Nothing is recorded on a schedule or stored with the logbook.

Required: a configurable interval (30 minutes), scheduling on observation time so replays work, persistent records, measured values taking precedence, no duplicates, and a documented policy for replayed periods.

### Notes and pictures

Text notes are stored in `*.events.json`. There are no attachments, and back-ups contain JSON only.

Required: attachment metadata, a separate attachment folder, validated upload and download (type, size, file name, path), optional thumbnails, and a back-up that covers them or documents that it does not.

## Order of work

1. Multiple engines
2. Multiple tanks
3. Trackpoint storage and editing
4. Weather and sea state scheduling
5. Picture attachments
6. Regression and replay tests, final documentation check

Work pauses after each step for review.

## Known problems

Found while analysing the code, not yet fixed:

- Generated `GGA` sentences contain fixed values for fix quality, HDOP and altitude, and 8 satellites when the count is unknown.
- Generated `VHW` sentences label the magnetic heading as true.
- In SignalK mode the last known value of each measurement, except wind over ground, is repeated in every record, however old.
- `compressAfterDays: 0` does not disable compression; it behaves as 7.
- Replaying the same period again appends duplicate lines to the same day file.
- Per-sentence filter defaults apply only after the plugin configuration has been saved once.
