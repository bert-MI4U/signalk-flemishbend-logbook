# Testing

## Automated

```bash
npm test
npm run check-lang
```

Node.js 22 or later (built-in test runner). Tests use temporary folders, never real logbook data.

| File | Covers |
|---|---|
| `test/delta-input.test.js` | SignalK mode end to end with a fake server: timestamps, sample interval, coordinates, wind |
| `test/timestamps.test.js` | Timestamp priority, file date, NMEA date and time |
| `test/rename.test.js` | Names, legacy titles, legacy log folder, unchanged storage names |
| `test/engine.test.js` | Engine timeline, midnight crossing, open runs |

Not yet covered: the web app, the HTTP API, back-up and restore, and most of the parser.

## Replay with signalk-feed

Use a local test server, never a live vessel system.

1. Set **Input source** to SignalK and **Log Directory** to an empty test folder.
2. Install the working copy and restart Signal K. An installed plugin is a copy, so repeat this after every change:

   ```bash
   npm install --prefix <signalk config folder> --omit=dev <path to this repository>
   ```

3. Replay a trip with `signalk-feed`.
4. Check that the day files carry the trip's dates, that track and times match the source, and that TWS and TWD appear.
5. Disable the plugin afterwards. Move the test logs away before replaying the same period again, or the lines are added twice.
