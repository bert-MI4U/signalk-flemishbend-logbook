# Languages

Every text in the app and in the event log comes from a JSON file in this folder.
Nothing is translated online; the files are read from disk when SignalK starts.

## Add a language

1. Copy `en.json` to `<code>.json`, for example `de.json` or `pt-br.json`.
2. Set `_name` to the language's own name (shown in Settings) and translate the values.
   Leave the keys alone. Keep placeholders such as `{0}` and `{1}` in the text.
3. Restart SignalK. The language appears in Settings → Language.

You do not have to translate everything: a missing key shows the English text.

## Keep your own languages outside the plugin

Put the file in `lang/` inside your log directory instead
(on the Pi: `~/.signalk/plugin-config-data/signalk-flemishbend-logbook/nmea0183-logs/lang/`,
or, after upgrading, `~/.signalk/plugin-config-data/signalk-nmea0183-logger/nmea0183-logs/lang/`,
or the folder on your USB stick).
It survives plugin updates. A file there with the same code as a shipped language
overrides it key by key, so you can also correct a single word in `nl` without touching the plugin.

## Check your work

    npm run check-lang
    npm run check-lang /path/to/your/lang

shows missing keys, unknown keys and placeholders that differ from English.

Machine translation is fine as a first draft (do it on your laptop, then review the result),
but the plugin itself never needs an internet connection for this.
