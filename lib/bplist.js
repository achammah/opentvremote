/* Apple's binary property list, only what the keyboard messages use: dictionaries, arrays, text,
   bytes, integers, booleans, null and UID references. Layout: an 8-byte header, the objects, a
   table of their offsets, and a 32-byte trailer. */

var MAX_BYTES = 65536;
/* What one list may expand to: every byte read for an object (marker, number, length field, text,
   data, references), counted again each time the object is named. */
var MAX_EXPANDED = 131072;

function Uid(n) { this.uid = n; }

function readBE(buf, at, size) {
  var v = 0;
  var i;
  if (at < 0 || at + size > buf.length) { throw new Error('plist cut short'); }
  for (i = 0; i < size; i += 1) { v = v * 256 + buf[at + i]; }
  return v;
}

function parse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 40 || buf.length > MAX_BYTES || buf.toString('ascii', 0, 8) !== 'bplist00') {
    throw new Error('not a binary property list');
  }
  var t = buf.length - 32;
  var offsetSize = buf[t + 6];
  var refSize = buf[t + 7];
  var count = readBE(buf, t + 8, 8);
  var top = readBE(buf, t + 16, 8);
  var table = readBE(buf, t + 24, 8);
  if (count > 4096 || top >= count || offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8) {
    throw new Error('plist trailer refused');
  }
  var open = {};
  var visits = 0;
  var expanded = 0;

  function spend(n) {
    expanded += n;
    if (expanded > MAX_EXPANDED) { throw new Error('plist would expand past ' + MAX_EXPANDED); }
  }

  function object(index) {
    if (index >= count) { throw new Error('plist reference out of range'); }
    visits += 1;
    if (open[index] || visits > 8192) { throw new Error('plist loops or is too large'); }
    var at = readBE(buf, table + index * offsetSize, offsetSize);
    var marker = readBE(buf, at, 1);
    var kind = marker >> 4;
    var n = marker & 15;
    var out;
    var i;
    var key;
    var size;
    at += 1;
    spend(1);
    /* Every branch charges the bytes it reads before it reads them. */
    if (marker === 0) { return null; }
    if (marker === 8) { return false; }
    if (marker === 9) { return true; }
    if (kind === 1) {
      if (n > 4) { throw new Error('plist number of more than 16 bytes refused'); }
      spend(1 << n);
      return readBE(buf, at, 1 << n);
    }
    if (kind === 2) { spend(n === 2 ? 4 : 8); return n === 2 ? buf.readFloatBE(at) : buf.readDoubleBE(at); }
    if (kind === 3) { spend(8); return buf.readDoubleBE(at); }
    if (kind === 8) { spend(n + 1); return new Uid(readBE(buf, at, n + 1)); }
    if (n === 15) {
      size = 1 << (readBE(buf, at, 1) & 15);
      if (size > 8) { throw new Error('plist length field of more than 8 bytes refused'); }
      spend(1 + size);
      n = readBE(buf, at + 1, size);
      at += 1 + size;
    }
    if (n > buf.length) { throw new Error('plist length refused'); }
    if (kind === 4 || kind === 5 || kind === 6) { spend(kind === 6 ? 2 * n : n); }
    if (kind === 4 || kind === 5) {
      if (at + n > buf.length) { throw new Error('plist cut short'); }
      return kind === 4 ? buf.slice(at, at + n) : buf.toString('ascii', at, at + n);
    }
    if (kind === 6) {
      if (at + 2 * n > buf.length) { throw new Error('plist cut short'); }
      out = new Buffer(2 * n);
      for (i = 0; i < n; i += 1) { out.writeUInt16LE(buf.readUInt16BE(at + 2 * i), 2 * i); }
      return out.toString('utf16le');
    }
    if (kind === 10 || kind === 13) {
      spend((kind === 10 ? 1 : 2) * n * refSize);
      open[index] = true;
      out = kind === 10 ? [] : Object.create(null);
      for (i = 0; i < n; i += 1) {
        if (kind === 10) {
          out.push(object(readBE(buf, at + i * refSize, refSize)));
        } else {
          key = object(readBE(buf, at + i * refSize, refSize));
          if (typeof key !== 'string') { throw new Error('plist key is not a text'); }
          out[key] = object(readBE(buf, at + (n + i) * refSize, refSize));
        }
      }
      open[index] = false;
      return out;
    }
    throw new Error('plist object type not known: ' + marker);
  }

  return object(top);
}

/* The properties of an NSKeyedArchiver archive, following UID references
   (pyatv protocols/companion/keyed_archiver.py read_archive_properties). */
function isDictionary(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v) && !(v instanceof Uid);
}

function archiveProperty(archive, path) {
  if (!isDictionary(archive)) { return null; }
  var element = archive.$top;
  var objects = archive.$objects;
  var i;
  for (i = 0; i < path.length; i += 1) {
    if (!isDictionary(element) || !Object.prototype.hasOwnProperty.call(element, path[i])) { return null; }
    element = element[path[i]];
    if (element instanceof Uid) {
      element = Array.isArray(objects) && element.uid < objects.length ? objects[element.uid] : null;
    }
  }
  return element === undefined ? null : element;
}

function marker(kind, n) {
  if (n < 15) { return new Buffer([(kind << 4) | n]); }
  if (n < 256) { return new Buffer([(kind << 4) | 15, 0x10, n]); }
  return new Buffer([(kind << 4) | 15, 0x11, n >> 8, n & 255]);
}

function u16(n) {
  var b = new Buffer(2);
  b.writeUInt16BE(n, 0);
  return b;
}

/* Writes a property list of dictionaries, arrays, text, bytes, booleans, whole numbers from 0 to
   2^32-1, finite numbers with decimals (as 8-byte reals) and Uid values. */
function write(root) {
  var objects = [];

  function encodeText(s) {
    var i;
    var ascii = true;
    var le;
    var be;
    for (i = 0; i < s.length; i += 1) { if (s.charCodeAt(i) > 127) { ascii = false; } }
    if (ascii) { return Buffer.concat([marker(5, s.length), new Buffer(s, 'ascii')]); }
    le = new Buffer(s, 'utf16le');
    be = new Buffer(le.length);
    for (i = 0; i < le.length; i += 2) { be[i] = le[i + 1]; be[i + 1] = le[i]; }
    return Buffer.concat([marker(6, s.length), be]);
  }

  /* Returns the index of the object; containers refer to their children by 2-byte index. */
  function add(v) {
    var index = objects.length;
    var keys;
    var refs;
    objects.push(null);
    if (v instanceof Uid) {
      objects[index] = v.uid < 256 ? new Buffer([0x80, v.uid]) : Buffer.concat([new Buffer([0x81]), u16(v.uid)]);
    } else if (typeof v === 'boolean') {
      objects[index] = new Buffer([v ? 9 : 8]);
    } else if (typeof v === 'number' && isFinite(v) && Math.floor(v) !== v) {
      objects[index] = new Buffer(9);
      objects[index][0] = 0x23;
      objects[index].writeDoubleBE(v, 1);
    } else if (typeof v === 'number') {
      if (v < 0 || v > 0xffffffff || Math.floor(v) !== v) { throw new Error('plist: number out of range'); }
      objects[index] = new Buffer(5);
      objects[index][0] = 0x12;
      objects[index].writeUInt32BE(v, 1);
    } else if (typeof v === 'string') {
      objects[index] = encodeText(v);
    } else if (Buffer.isBuffer(v)) {
      objects[index] = Buffer.concat([marker(4, v.length), v]);
    } else if (Array.isArray(v)) {
      refs = v.map(add);
      objects[index] = Buffer.concat([marker(10, v.length)].concat(refs.map(u16)));
    } else {
      keys = Object.keys(v);
      refs = keys.map(add).concat(keys.map(function (k) { return add(v[k]); }));
      objects[index] = Buffer.concat([marker(13, keys.length)].concat(refs.map(u16)));
    }
    return index;
  }

  add(root);
  var parts = [new Buffer('bplist00', 'ascii')];
  var offsets = [];
  var at = 8;
  objects.forEach(function (o) {
    offsets.push(at);
    parts.push(o);
    at += o.length;
  });
  offsets.forEach(function (o) {
    var b = new Buffer(4);
    b.writeUInt32BE(o, 0);
    parts.push(b);
  });
  var trailer = new Buffer(32);
  trailer.fill(0);
  trailer[6] = 4;
  trailer[7] = 2;
  trailer.writeUInt32BE(objects.length, 12);
  trailer.writeUInt32BE(at, 28);
  parts.push(trailer);
  return Buffer.concat(parts);
}

module.exports.parse = parse;
module.exports.write = write;
module.exports.archiveProperty = archiveProperty;
module.exports.Uid = Uid;
