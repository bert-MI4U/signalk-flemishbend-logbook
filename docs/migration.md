# Migration

Make a back-up before upgrading.

## Upgrading from signalk-nmea0183-logger

The plugin id changed to `signalk-flemishbend-logbook`, and Signal K keys settings and data folders on that id.

1. Disable and uninstall `signalk-nmea0183-logger`. Running both would record everything twice.
2. To keep your settings, copy `~/.signalk/plugin-config-data/signalk-nmea0183-logger.json` to `signalk-flemishbend-logbook.json` in the same folder before enabling the new plugin. The setting names are unchanged. Without the copy, set your options (including a custom **Log Directory**) again.
3. Keep the folder `plugin-config-data/signalk-nmea0183-logger/`. With no Log Directory set, the plugin reads and writes the logbook there, as long as the new folder holds no logbook data. Nothing is moved, copied or deleted.

If both folders already hold logbook data, the new one is used and the server log names the folder that is not shown. To see the old data, set **Log Directory** to it, or merge the folders yourself after making a back-up.

Also update:

- Scripts using `/plugins/signalk-nmea0183-logger/api/...` to `/plugins/signalk-flemishbend-logbook/api/...`.
- Nothing is needed for notification consumers: the legacy `notifications.plugins.nmea0183-logger.*` paths are still published.

## Changes in this fork that affect existing data

- **Statistics caches** are rebuilt automatically (schema version 5).
- **Logs written in SignalK mode by earlier builds of this fork** can hold shifted or current-day timestamps and repeated positions. They are not corrected automatically. To redo a replayed period, first move the affected files out of the log folder, then replay.
- **Coordinates** with minutes below 10 were written without a leading zero (`510.0600` instead of `5100.0600`). The logbook reads both; other NMEA software may misread the old form.
- **Sample interval** now counts observation time. See [configuration](configuration.md).
