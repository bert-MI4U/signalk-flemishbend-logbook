'use strict';

/**
 * Streaming ZIP writer with no dependencies.
 *
 * Logs can be hundreds of megabytes, so nothing is held in memory: each file is read, compressed
 * and written to the response in chunks, one after the other, with back-pressure (a slow phone slows
 * the reading down instead of filling the Pi's memory). Sizes and checksums are not known up front,
 * so every entry uses a "data descriptor" after its data, which every common unzip tool understands.
 *
 * Limits: classic ZIP (no ZIP64): at most ~4 GB in total. The caller checks that first.
 */

const fs = require('fs');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf, crc) {
  let c = (crc ^ 0xFFFFFFFF) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function dosDateTime(d) {
  d = d || new Date();
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

/**
 * Write a ZIP to `res`.
 * @param {http.ServerResponse} res
 * @param {Array<{name:string, file?:string, data?:Buffer|string, mtime?:Date}>} entries
 * @returns {Promise<boolean>} true when complete, false when the client went away
 */
async function writeZip(res, entries) {
  let closed = false;
  res.on('close', () => { closed = true; });
  let offset = 0;
  const central = [];

  const write = buf => new Promise(resolve => {
    if (closed) return resolve();
    offset += buf.length;
    if (res.write(buf)) resolve(); else res.once('drain', resolve);
  });

  for (const e of entries) {
    if (closed) return false;
    const name = Buffer.from(e.name, 'utf8');
    const dt = dosDateTime(e.mtime);
    const headerOffset = offset;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0808, 6);          // bit 3: sizes follow the data; bit 11: UTF-8 names
    lh.writeUInt16LE(8, 8);               // deflate
    lh.writeUInt16LE(dt.time, 10);
    lh.writeUInt16LE(dt.date, 12);
    lh.writeUInt16LE(name.length, 26);
    await write(Buffer.concat([lh, name]));

    let crc = 0, usize = 0, csize = 0;
    const df = zlib.createDeflateRaw({ level: 3 });
    let src;
    if (e.file) {
      src = fs.createReadStream(e.file);
      src.on('error', () => df.end());     // a log that vanished mid-way ends this entry; the zip stays valid
    } else {
      const { Readable } = require('stream');
      src = Readable.from([Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data))]);
    }
    src.on('data', c => { crc = crc32(c, crc); usize += c.length; });
    res.once('close', () => { src.destroy(); df.destroy(); });
    src.pipe(df);
    try {
      for await (const chunk of df) { csize += chunk.length; await write(chunk); }
    } catch (err) { /* client left */ }
    if (closed) return false;

    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc, 4);
    dd.writeUInt32LE(csize, 8);
    dd.writeUInt32LE(usize, 12);
    await write(dd);
    central.push({ name, dt, crc, csize, usize, headerOffset });
  }

  const cdStart = offset;
  for (const c of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(20, 6);
    h.writeUInt16LE(0x0808, 8);
    h.writeUInt16LE(8, 10);
    h.writeUInt16LE(c.dt.time, 12);
    h.writeUInt16LE(c.dt.date, 14);
    h.writeUInt32LE(c.crc, 16);
    h.writeUInt32LE(c.csize, 20);
    h.writeUInt32LE(c.usize, 24);
    h.writeUInt16LE(c.name.length, 28);
    h.writeUInt32LE(c.headerOffset, 42);
    await write(Buffer.concat([h, c.name]));
  }
  const cdSize = offset - cdStart;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(cdStart, 16);
  await write(end);
  if (!closed) res.end();
  return !closed;
}

module.exports = { writeZip, crc32 };
