// Minimal EXIF reader for JPEG: capture time and GPS position.
(function () {
  async function readExif(file) {
    try {
      const buf = await file.slice(0, 256 * 1024).arrayBuffer();
      return parse(new DataView(buf));
    } catch (e) {
      return {};
    }
  }

  function parse(v) {
    if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return {};
    let off = 2;
    while (off + 4 < v.byteLength) {
      const marker = v.getUint16(off);
      const len = v.getUint16(off + 2);
      if (marker === 0xffe1 && v.getUint32(off + 4) === 0x45786966) {
        return parseTiff(v, off + 10);
      }
      if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) break;
      off += 2 + len;
    }
    return {};
  }

  function parseTiff(v, start) {
    const little = v.getUint16(start) === 0x4949;
    const u16 = (o) => v.getUint16(o, little);
    const u32 = (o) => v.getUint32(o, little);
    const readIFD = (ifdOff) => {
      const tags = {};
      const abs = start + ifdOff;
      if (abs + 2 > v.byteLength) return tags;
      const n = u16(abs);
      for (let i = 0; i < n; i++) {
        const e = abs + 2 + i * 12;
        if (e + 12 > v.byteLength) break;
        const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
        tags[tag] = readValue(e, type, count);
      }
      return tags;
    };
    const readValue = (e, type, count) => {
      const sizes = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
      const size = (sizes[type] || 1) * count;
      const ptr = size > 4 ? start + u32(e + 8) : e + 8;
      if (ptr + size > v.byteLength) return null;
      if (type === 2) {
        let s = "";
        for (let i = 0; i < count; i++) {
          const c = v.getUint8(ptr + i);
          if (!c) break;
          s += String.fromCharCode(c);
        }
        return s;
      }
      const out = [];
      for (let i = 0; i < count; i++) {
        if (type === 3) out.push(u16(ptr + i * 2));
        else if (type === 4) out.push(u32(ptr + i * 4));
        else if (type === 5) out.push(u32(ptr + i * 8) / (u32(ptr + i * 8 + 4) || 1));
        else if (type === 10) out.push(v.getInt32(ptr + i * 8, little) / (v.getInt32(ptr + i * 8 + 4, little) || 1));
        else out.push(v.getUint8(ptr + i));
      }
      return count === 1 ? out[0] : out;
    };

    const ifd0 = readIFD(u32(start + 4));
    const exif = ifd0[0x8769] ? readIFD(ifd0[0x8769]) : {};
    const gps = ifd0[0x8825] ? readIFD(ifd0[0x8825]) : {};
    const out = {};

    const dt = exif[0x9003] || exif[0x9004] || ifd0[0x0132];
    if (typeof dt === "string") {
      const m = dt.match(/(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/);
      if (m) {
        const offset = exif[0x9011] || exif[0x9010]; // "+08:00"
        if (typeof offset === "string" && /^[+-]\d\d:\d\d$/.test(offset)) {
          out.takenAt = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${offset}`);
        } else {
          // no zone stored: interpret in the phone's local time
          out.takenAt = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
        }
      }
    }
    const dms = (a) => (Array.isArray(a) ? a[0] + a[1] / 60 + a[2] / 3600 : null);
    const lat = dms(gps[2]), lon = dms(gps[4]);
    if (lat != null && lon != null && (lat !== 0 || lon !== 0)) {
      out.lat = gps[1] === "S" ? -lat : lat;
      out.lon = gps[3] === "W" ? -lon : lon;
    }
    return out;
  }

  window.Exif = { readExif, parse };
})();
