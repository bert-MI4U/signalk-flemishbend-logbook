'use strict';

/**
 * Map tile cache for the Pi.
 *
 * The web app asks the plugin for tiles (/tiles/osm/{z}/{x}/{y}.png, /tiles/seamark/...).
 * A tile that was seen once with internet is stored on disk and served from there for every
 * device on the boat, with or without internet afterwards.
 *
 *  - Nothing is prefetched or bulk-downloaded: only tiles somebody actually looks at.
 *    (OSM's tile usage policy forbids bulk downloading.)
 *  - At most 2 requests to the tile servers at a time, identifying User-Agent, fixed hosts.
 *  - A tile older than TTL is served immediately and refreshed in the background.
 *    When the refresh fails (no internet) the old tile simply stays.
 *  - After a failed fetch the servers are left alone for 60 s, so offline browsing stays fast.
 *  - Disk use is capped; the oldest tiles are removed first.
 *
 * Async fs only: this runs inside the SignalK server process.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const https = require('https');

const LAYERS = {
  osm:     { host: 'tile.openstreetmap.org', prefix: '' },
  seamark: { host: 'tiles.openseamap.org',   prefix: '/seamark' }
};
const TTL_MS = 7 * 86400000;
const MAX_UPSTREAM = 2;
const TIMEOUT_MS = 4000;
const BACKOFF_MS = 60000;
const MAX_TILE_BYTES = 300 * 1024;
const MIN_MAX_MB = 50;

function createTileCache(opts) {
  const dir = opts.dir;
  const userAgent = opts.userAgent;
  const maxBytes = () => Math.max(MIN_MAX_MB, Number(opts.maxMb && opts.maxMb()) || 500) * 1048576;
  const log = opts.log || (() => {});

  let active = 0;
  const waiting = [];
  const inflight = new Map();      // key -> Promise<Buffer|null>
  let downUntil = 0;
  let stat = { files: 0, bytes: 0, scanned: null };
  let addedSinceScan = 0;
  let scanning = false;
  let timer = null;

  function acquire() {
    if (active < MAX_UPSTREAM) { active++; return Promise.resolve(); }
    return new Promise(r => waiting.push(r));
  }
  function release() {
    const next = waiting.shift();
    if (next) next(); else active--;
  }

  function fetchUpstream(layer, z, x, y) {
    const L = LAYERS[layer];
    return new Promise(resolve => {
      let done = false;
      const finish = v => { if (!done) { done = true; resolve(v); } };
      const req = https.get({
        host: L.host, path: `${L.prefix}/${z}/${x}/${y}.png`,
        headers: { 'User-Agent': userAgent, 'Accept': 'image/png' },
        timeout: TIMEOUT_MS
      }, res => {
        if (res.statusCode !== 200 || !/^image\//.test(res.headers['content-type'] || '')) {
          res.resume();
          // 404 etc. = that tile does not exist, not an outage
          if (res.statusCode >= 500 || res.statusCode === 429) downUntil = Date.now() + BACKOFF_MS;
          return finish(null);
        }
        const chunks = []; let size = 0;
        res.on('data', c => {
          size += c.length;
          if (size > MAX_TILE_BYTES) { req.destroy(); finish(null); } else chunks.push(c);
        });
        res.on('end', () => finish(Buffer.concat(chunks)));
        res.on('error', () => finish(null));
      });
      req.on('timeout', () => { downUntil = Date.now() + BACKOFF_MS; req.destroy(); finish(null); });
      req.on('error', () => { downUntil = Date.now() + BACKOFF_MS; finish(null); });
    });
  }

  /** Download one tile and store it. Concurrent callers for the same tile share one request. */
  function download(layer, z, x, y, file) {
    if (Date.now() < downUntil) return Promise.resolve(null);
    const key = `${layer}/${z}/${x}/${y}`;
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      await acquire();
      try {
        if (Date.now() < downUntil) return null;
        const buf = await fetchUpstream(layer, z, x, y);
        if (!buf || !buf.length) return null;
        try {
          await fsp.mkdir(path.dirname(file), { recursive: true });
          const tmp = `${file}.${process.pid}.tmp`;
          await fsp.writeFile(tmp, buf);
          await fsp.rename(tmp, file);
          addedSinceScan += buf.length;
          if (addedSinceScan > 25 * 1048576) scan();
        } catch (e) { log('tile write: ' + e.message); }
        return buf;
      } finally { release(); inflight.delete(key); }
    })();
    inflight.set(key, p);
    return p;
  }

  function send(res, buf, extra) {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (extra) res.setHeader('X-Tile-Cache', extra);
    res.writeHead(200);
    res.end(buf);
  }
  function miss(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.writeHead(404);
    res.end();
  }

  /** Serve /tiles/<layer>/<z>/<x>/<y>.png. Resolves when the response has been sent. */
  async function handle(res, layer, z, x, y) {
    if (!LAYERS[layer]) return miss(res);
    z = +z; x = +x; y = +y;
    if (![z, x, y].every(Number.isInteger) || z < 0 || z > 19 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return miss(res);
    const file = path.join(dir, layer, String(z), String(x), `${y}.png`);

    let st = null;
    try { st = await fsp.stat(file); } catch (e) { /* not cached yet */ }

    if (st) {
      let buf = null;
      try { buf = await fsp.readFile(file); } catch (e) { /* removed by eviction meanwhile */ }
      if (buf) {
        if (Date.now() - st.mtimeMs > TTL_MS) download(layer, z, x, y, file).catch(() => {});   // refresh later
        return send(res, buf, 'hit');
      }
    }
    const buf = await download(layer, z, x, y, file).catch(() => null);
    if (buf) return send(res, buf, 'miss');
    return miss(res);
  }

  /** Count files and size; remove the oldest tiles when over the limit. */
  async function scan() {
    if (scanning) return;
    scanning = true;
    try {
      const files = [];
      const walk = async d => {
        let ents;
        try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch (e) { return; }
        for (const e of ents) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) await walk(p);
          else if (e.name.endsWith('.png')) {
            try { const s = await fsp.stat(p); files.push({ p, size: s.size, t: s.mtimeMs }); } catch (err) { /* gone */ }
          } else if (e.name.endsWith('.tmp')) {
            try { const s = await fsp.stat(p); if (Date.now() - s.mtimeMs > 600000) await fsp.unlink(p); } catch (err) { /* ignore */ }
          }
          // let the event loop breathe on big caches
          if (files.length % 500 === 499) await new Promise(r => setImmediate(r));
        }
      };
      await walk(dir);
      let total = files.reduce((a, f) => a + f.size, 0);
      const limit = maxBytes();
      if (total > limit) {
        files.sort((a, b) => a.t - b.t);
        const target = limit * 0.9;
        let i = 0;
        while (total > target && i < files.length) {
          try { await fsp.unlink(files[i].p); total -= files[i].size; files[i].gone = true; } catch (e) { /* ignore */ }
          i++;
          if (i % 500 === 0) await new Promise(r => setImmediate(r));
        }
        log(`tile cache trimmed to ${(total / 1048576).toFixed(0)} MB`);
      }
      stat = { files: files.filter(f => !f.gone).length, bytes: total, scanned: new Date().toISOString() };
      addedSinceScan = 0;
    } finally { scanning = false; }
  }

  function start() {
    stop();
    setTimeout(() => scan().catch(() => {}), 30000).unref();
    timer = setInterval(() => scan().catch(() => {}), 6 * 3600000);
    timer.unref();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  function status() {
    return { files: stat.files, mb: Math.round(stat.bytes / 104857.6) / 10, maxMb: Math.round(maxBytes() / 1048576), scanned: stat.scanned, online: Date.now() >= downUntil };
  }

  return { handle, scan, start, stop, status };
}

module.exports = { createTileCache, LAYERS, TTL_MS };
