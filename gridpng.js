/**
 * gridpng.js — render a ReKindle avatar grid to a PNG, with zero dependencies.
 *
 * ReKindle stores hand-drawn avatars as `customAvatar` in user_cards /
 * users_public: an array (Firebase may return it as a sparse OBJECT with
 * numeric keys) of 64 (8x8) or 256 (16x16) values in the 0..1 range where
 * the value is "ink amount":
 *     v >= 1  -> black
 *     0 < v < 1 -> gray, level = Math.round((1 - v) * 255)
 *     v <= 0 (or missing) -> white (cell not drawn)
 * This mirrors drawAvatar() in kindlechat exactly, so a rendered grid is
 * pixel-identical to what users see on rekindle.ink.
 *
 * PNG encoding is hand-rolled on top of Node's built-in zlib — grayscale
 * 8-bit, no interlace, one filter-byte-0-prefixed scanline per row.
 */

const zlib = require('zlib');

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}

/**
 * Accepts an array OR a Firebase sparse object ({0: 0.5, 255: 1, ...}).
 * Returns a plain array of clamped numbers (holes -> 0) whose length is
 * exactly 64 or 256, or null when the input is not a valid avatar grid.
 */
function normalizeGrid(value) {
    if (!value || typeof value !== 'object') return null;
    const maxLen = 256;
    let arr = null;
    if (Array.isArray(value)) {
        if (value.length !== 64 && value.length !== 256) return null;
        arr = value;
    } else {
        arr = new Array(maxLen).fill(undefined);
        let top = -1;
        for (const key of Object.keys(value)) {
            const idx = parseInt(key, 10);
            if (Number.isNaN(idx) || idx < 0 || idx >= maxLen) return null;
            arr[idx] = value[key];
            if (idx > top) top = idx;
        }
        if (top < 0) return null; // empty object, not a grid
        // trim to the smallest legal length that holds the data
        const size = top < 64 ? 64 : 256;
        arr = arr.slice(0, size);
    }
    const out = new Array(arr.length);
    for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        if (v === undefined || v === null) { out[i] = 0; continue; }
        const n = Number(v);
        if (!Number.isFinite(n)) return null;
        out[i] = Math.min(1, Math.max(0, n));
    }
    return out;
}

/** Ink value -> 8-bit gray pixel, exactly like drawAvatar(). */
function inkToGray(v) {
    if (v <= 0) return 255;                     // not drawn -> white canvas
    if (v >= 1) return 0;                       // full ink -> black
    return Math.round((1 - v) * 255);
}

/**
 * Grid -> base64 PNG data URI ("data:image/png;base64,...").
 * Throws on invalid input; use normalizeGrid first for lenient parsing.
 */
function gridToPngBase64(grid) {
    const size = Math.round(Math.sqrt(grid.length));
    if (size * size !== grid.length) throw new Error('grid is not square');

    // IHDR: 8-bit grayscale (color type 0)
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8;   // bit depth
    ihdr[9] = 0;   // color type: grayscale
    ihdr[10] = 0;  // compression
    ihdr[11] = 0;  // filter
    ihdr[12] = 0;  // interlace

    // Raw image data: each row prefixed by filter byte 0 (None)
    const raw = Buffer.alloc(size * (size + 1));
    for (let y = 0; y < size; y++) {
        const rowStart = y * (size + 1);
        raw[rowStart] = 0;
        for (let x = 0; x < size; x++) {
            raw[rowStart + 1 + x] = inkToGray(grid[y * size + x]);
        }
    }

    const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), // signature
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
    return 'data:image/png;base64,' + png.toString('base64');
}

module.exports = { normalizeGrid, gridToPngBase64, inkToGray };
