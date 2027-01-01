# Configuration

Set in Signal K Admin → Plugin Config → signalk-flemishbend-logbook. Language, units, theme and time zone are set per device in the web app.

Setting names are the same as in `signalk-nmea0183-logger`.

## General

| Key | Type | Default | Purpose and allowed values |
|---|---|---|---|
| `inputSource` | string | `nmea0183` | `nmea0183` logs raw sentences; `signalk` generates them from the data model (works with NMEA2000) |
| `deltaIntervalSec` | number | `10` | SignalK mode: minimum time between recorded positions, in observation time. Above 0 |
| `displayTitle` | string | `signalk-flemishbend-logbook` | Header title |
| `logDirectory` | string | empty | Empty for the [default folder](data-formats.md#files). A relative path is resolved against the server's working directory. If the parent folder is missing, the default is used |
| `apiPort` | number | `3033` | Port of the web app and public API |
| `includeTimestamp` | boolean | `true` | ISO 8601 prefix on each line. Without it, analysis loses timing information |

`deltaIntervalSec` used to be a wall-clock timer. It now counts observation time, so live use is unchanged in spacing, replays keep their points, and nothing is written while no new position arrives.

## `throttle`

| Key | Type | Default | Purpose |
|---|---|---|---|
| `aisThrottleSec` | number | `30` | At most one AIS message per vessel per period |
| `gpsDedupRMC` | boolean | `true` | Skip `GGA` and `GLL` when `RMC` is available, and throttle `VDO` |
| `vdoHeartbeatSec` | number | `180` | With de-duplication on, one `VDO` per period; 0 skips all |

## `fileManagement`

| Key | Type | Default | Purpose |
|---|---|---|---|
| `maxFileSizeMB` | number | `250` | Start a new part file above this size; 0 is unlimited |
| `movingSogThresholdKn` | number | `0.5` | Slower than this counts as not moving |
| `vdoFallbackSec` | number | `60` | Use own-vessel AIS position when no `RMC` for this long; 0 disables |
| `backupAutoDays` | number | `7` | Automatic back-up interval; 0 disables |
| `backupDirectory` | string | empty | Extra back-up folder, for example a USB stick |
| `tileCacheMaxMb` | number | `500` | Map tile cache size, minimum 50 |
| `compressAfterDays` | number | `7` | Gzip older logs |
| `autoTrashDays` | number | `30` | Permanently delete trashed logs; 0 disables |

## `events`

| Key | Type | Default |
|---|---|---|
| `evCourseEnabled` | boolean | `true` |
| `evCourseDeg` | number | `30` |
| `evWindEnabled` | boolean | `true` |
| `evWindKn` | number | `5` |
| `evEngineEnabled` | boolean | `true` |
| `evEngineRpmThreshold` | number | `100` |
| `evBatteryEnabled` | boolean | `true` |
| `evBatteryLowV` | number | `12.0` |

## Sentence filter

`sentenceFilter.logAllSentences` (default `false`) logs everything. `sentenceFilter.logUnknownSentences` (default `true`) logs types not in the list.

Each known type has a boolean `log_<TYPE>`, default `true`, in the groups `sentencesNav`, `sentencesCompass`, `sentencesWind`, `sentencesDepth`, `sentencesSpeed`, `sentencesWptRoute`, `sentencesEnv`, `sentencesAIS` and `sentencesMisc`.

These defaults take effect once the configuration has been saved. After an update that adds a type (such as `VLW`, the trip log), save the configuration again or it is not logged.

## Example

```json
{
  "enabled": true,
  "configuration": {
    "inputSource": "signalk",
    "deltaIntervalSec": 10,
    "logDirectory": "/media/usb/logbook",
    "apiPort": 3033,
    "includeTimestamp": true,
    "throttle": { "aisThrottleSec": 30, "gpsDedupRMC": true },
    "fileManagement": { "maxFileSizeMB": 250, "backupAutoDays": 7 },
    "sentencesNav": { "log_RMC": true, "log_GGA": true },
    "sentencesWind": { "log_MWV": true, "log_MWD": true }
  }
}
```
