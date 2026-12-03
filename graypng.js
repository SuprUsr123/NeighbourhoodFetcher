/**
 * Minimal pure-Node grayscale PNG encoder — no canvas, no dependencies.
 *
 * rekindle.ink stores hand-drawn profile pictures as `customAvatar` grids
 * (N*N grayscale values, 0..1 floats) in the users_public RTDB. This turns
 * one of those grids into a real PNG data URI that the Directory and the
 * Gallery can render directly, so avatars arrive without anyone ever
 * visiting the profile.
 *
 * PNG layout: signature + IHDR (8-bit grayscale) + IDAT (zlib) + IEND,
 * with CRC32 per chunk. One filter byte (0 = None) per scanline.
 */

const zlib = require('zlib');

const CRC_TABLE = (() => {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table[n] = c;
    }
    return table;
})();

function crc32(buf) {
    let crc = -1;
    for (let i = 0; i < buf.length; i++) {
        crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xFF];
    }
    return (crc ^ -1) >>> 0;
}

function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}

/**
 * values: array of N*N numbers (0..1 floats as rekindle uses, or plain
 * 0..255 ints — both work). Returns a data:image/png;base64,... string,
 * or null when the input is not a square grid in the 4x4..64x64 range.
 */
function renderGrayPng(values) {
    if (!Array.isArray(values)) return null;
    const n = values.length;
    const side = Math.round(Math.sqrt(n));
    if (side < 4 || side > 64 || side * side !== n) return null;

    const pixels = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
        const v = Number(values[i]);
        let g;
        if (!Number.isFinite(v)) g = 255;
        else if (v <= 1) g = Math.round(v * 255);
        else g = Math.round(v);
        pixels[i] = Math.min(255, Math.max(0, g));
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(side, 0);          // width
    ihdr.writeUInt32BE(side, 4);          // height
    ihdr[8] = 8;                          // bit depth
    ihdr[9] = 0;                          // color type: grayscale
    ihdr[10] = 0;                         // compression: deflate
    ihdr[11] = 0;                         // filter method: 0
    ihdr[12] = 0;                         // interlace: none

    // one filter byte (0 = None) per scanline, then the row pixels
    const raw = Buffer.alloc((side + 1) * side);
    for (let y = 0; y < side; y++) {
        raw[y * (side + 1)] = 0;
        pixels.copy(raw, y * (side + 1) + 1, y * side, (y + 1) * side);
    }

    const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
    return 'data:image/png;base64,' + png.toString('base64');
}

module.exports = { renderGrayPng };
