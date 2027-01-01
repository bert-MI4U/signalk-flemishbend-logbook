# Data formats

## Files

Default folder: `~/.signalk/plugin-config-data/signalk-flemishbend-logbook/nmea0183-logs/` (see [migration](migration.md) for upgraded installations).

| File | Content |
|---|---|
| `nmea0183_YYYY-MM-DD.log` | Logged sentences of one UTC date |
| `nmea0183_YYYY-MM-DD_partN.log` | Further parts when the size limit is exceeded |
| `*.log.gz` | Compressed older logs |
| `*.stats.json` | Cached parse results (rebuilt automatically) |
| `*.events.json` | Manual events and notes |
| `voyages.json`, `crew.json`, `places.json` | Voyages, crew, named places |
| `engine.json` | Engine, fuel and maintenance data |
| `engine-auto-runs.json` | Index of RPM-detected engine runs (rebuilt automatically) |
| `harbors.json` | Optional override of the built-in harbour list |
| `settings.json` | Settings saved from the web app (language) |
| `tile-cache/`, `backups/`, `lang/` | Map tiles, saved back-ups, your own languages |

## Log lines

An ISO 8601 UTC timestamp, a space and an NMEA0183 sentence:

```
2025-04-25T10:00:00.000Z $GPRMC,100000,A,5100.0000,N,00403.0000,E,4.9,,250425,,,A*65
2025-04-25T10:00:00.000Z $IIMWD,350.0,T,,M,9.7,N,5.0,M*61
```

The prefix is the primary time of a line; without it the parser falls back to the date and time inside `RMC`.

### Timestamps

| Kind | Meaning |
|---|---|
| Observation | Time at which the value was measured; used for log lines, file date and NMEA date and time fields |
| Delta | Timestamp on the Signal K update; in SignalK mode this is the observation time |
| Reception | Server time at which the plugin received the value; used when nothing else is available |

## Sentences generated in SignalK mode

Signal K uses SI units (m/s, radians, Kelvin, Pascal, ratios). They are converted to knots, degrees, °C, bar and percent.

| Sentence | Signal K paths |
|---|---|
| `RMC`, `GGA` | `navigation.position`, `speedOverGround`, `courseOverGroundTrue`, `gnss.satellites` |
| `HDG` | `navigation.headingMagnetic`, `magneticVariation` |
| `MWD` | `environment.wind.directionTrue`, `speedOverGround` |
| `MWV,…,T` | `environment.wind.speedTrue`, `angleTrueWater` |
| `MWV,…,R` | `environment.wind.speedApparent`, `angleApparent` |
| `DBT` | `environment.depth.belowTransducer` |
| `RSA` | `steering.rudderAngle` |
| `XTE` | `navigation.courseRhumbline.crossTrackError` |
| `RPM` | `propulsion.0.revolutions` |
| `VHW` | `navigation.speedThroughWater`, `headingMagnetic` |
| `VLW` | `navigation.trip.log` from instruments (the plugin's own published value is ignored) |
| `MTA`, `MDA` | `environment.outside.temperature`, `pressure` |
| `MTW` | `environment.water.temperature` |
| `XDR` | `tanks.fuel.0.currentLevel`; `electrical.batteries.0.voltage`, `current`, `capacity.stateOfCharge`; `electrical.chargers.0.current` |

`MWD` is `$IIMWD,<direction °T>,T,,M,<knots>,N,<m/s>,M`. Wind is only written when observed within the sample interval (at least 60 seconds) of the position. Direction is where the wind comes from, as in Signal K.

Other vessels are stored as `$SKAIS,<mmsi>,<lat>,<N/S>,<lon>,<E/W>,<sog kn>,<cog °>`.

## Replay data (`/api/logs/<file>/replay`)

One frame per track point, not thinned:

```json
{ "t": 1745575200000, "lat": 51.0, "lon": 4.05, "sog": 4.9, "cog": 90, "stw": null, "hdg": null,
  "tws": 9.7, "twd": 350, "aws": null, "awa": null, "twa": null, "depth": null, "log": 1.0, "dist": 0 }
```

Speeds are knots, angles degrees, depth metres. `log` is the instruments' trip log and `dist` the distance since the start of the track, both in nm. A value comes from the sentences logged after the fix, or from one at most 60 seconds older; otherwise it is `null`.

## Statistics cache (`.stats.json`), schema version 5

The first property is `schemaVersion`; a cache with another version is rebuilt.

Track points:

```json
{ "lat": 51.0, "lon": 4.05, "sog": 4.9, "cog": null, "time": "2025-04-25T10:00:00.000Z" }
```

`lat` and `lon` are decimal degrees, `sog` knots, `cog` degrees true. Unknown values are `null`. A point taken from own-vessel AIS also has `"src": "vdo"`.

Wind fields:

| Field | Unit | Meaning |
|---|---|---|
| `twsAvgKn`, `twsMaxKn` | knots | Wind speed |
| `twdAvgDeg` | ° true, 0–359 | Circular mean wind direction (new in 5) |
| `weatherIntervals[].measuredTWS` | knots | Average per hour of day |
| `weatherIntervals[].measuredTWD` | ° true, 0–359 | Circular mean per hour of day (new in 5) |

The chart and weather table take wind speed from `MWV` true wind, or apparent wind with water speed, when present, and from `MWD` otherwise.

The CSV export has a `TWD avg` row in degrees.

## Events (`.events.json`)

```json
{
  "manualEvents": [
    { "type": "engine", "time": "2025-04-25T09:55:00.000Z", "detail": "", "manual": true,
      "engineState": "on", "engineHours": 617.3 }
  ],
  "notes": { "note:2025-04-25T10:30:00.000Z:Reefed": "First reef" },
  "logNote": "Day note",
  "engineReadings": { "2025-04-25T11:00:00.000Z": 618.1 }
}
```

- `type`: `hazard`, `sighting`, `vhf`, `note`, `custom` or `engine`.
- `notes` are keyed by `type:time:detail` of the event.
- `engineReadings` are hour-meter readings for automatically detected engine events.
- Optional: `note`, `engineState`, `engineHours`, `engineHoursEst`, `logNote`, `engineReadings`.

## Back-up

One JSON file: `{ "kind": "sailing-log-backup", "version": 1, "plugin", "created", "files": { "<name>": <content> } }`. It holds the events, engine, places, harbour, crew, voyage and settings files, not the logs or caches.
