/* OPACK, the format of every Companion Link message (pyatv support/opack.py). */

function intBytes(tag, value, size) {
  var out = new Buffer(1 + size);
  var i;
  out[0] = tag;
  for (i = 0; i < size; i += 1) {
    out[1 + i] = ((value % 256) + 256) % 256;
    value = Math.floor(value / 256);
  }
  return out;
}

/* Text, bytes, integers, booleans, null, arrays and plain objects. */
function pack(v) {
  var body;
  var parts;
  var keys;
  if (v === null || v === undefined) { return new Buffer([4]); }
  if (v === true) { return new Buffer([1]); }
  if (v === false) { return new Buffer([2]); }
  if (typeof v === 'number') {
    if (Math.floor(v) !== v) { throw new Error('OPACK: only integers are packed'); }
    /* Apple's integers are signed: 2147483648 takes 8 bytes. In 4 it is read as a negative number, and
       the phone then waits for ever for the answer to its request. */
    if (v >= -1 && v < 0x28) { return new Buffer([v + 8]); }
    if (v >= -0x80 && v <= 0x7f) { return intBytes(0x30, v, 1); }
    if (v >= -0x8000 && v <= 0x7fff) { return intBytes(0x31, v, 2); }
    if (v >= -0x80000000 && v <= 0x7fffffff) { return intBytes(0x32, v, 4); }
    return intBytes(0x33, v, 8);
  }
  if (typeof v === 'string') {
    body = new Buffer(v, 'utf8');
    if (body.length <= 0x20) { return Buffer.concat([new Buffer([0x40 + body.length]), body]); }
    if (body.length <= 0xff) { return Buffer.concat([intBytes(0x61, body.length, 1), body]); }
    if (body.length <= 0xffff) { return Buffer.concat([intBytes(0x62, body.length, 2), body]); }
    return Buffer.concat([intBytes(0x63, body.length, 3), body]);
  }
  if (Buffer.isBuffer(v)) {
    if (v.length <= 0x20) { return Buffer.concat([new Buffer([0x70 + v.length]), v]); }
    if (v.length <= 0xff) { return Buffer.concat([intBytes(0x91, v.length, 1), v]); }
    if (v.length <= 0xffff) { return Buffer.concat([intBytes(0x92, v.length, 2), v]); }
    return Buffer.concat([intBytes(0x93, v.length, 4), v]);
  }
  if (Array.isArray(v)) {
    parts = [new Buffer([0xd0 + Math.min(v.length, 15)])].concat(v.map(pack));
    if (v.length >= 15) { parts.push(new Buffer([3])); }
    return Buffer.concat(parts);
  }
  keys = Object.keys(v);
  parts = [new Buffer([0xe0 + Math.min(keys.length, 15)])];
  keys.forEach(function (k) { parts.push(pack(k), pack(v[k])); });
  if (keys.length >= 15) { parts.push(new Buffer([3])); }
  return Buffer.concat(parts);
}

function readLE(buf, at, size) {
  var v = 0;
  var i;
  for (i = size - 1; i >= 0; i -= 1) { v = v * 256 + buf[at + i]; }
  return v;
}

/* What the back-references of one message may add to it, in bytes (8 for a number). */
var MAX_REFERENCED = 131072;

function unpack(buf) {
  var pos = 0;
  var seen = [];
  var seenKeys = {};
  var depth = 0;
  var referenced = 0;

  function need(n) {
    if (pos + n > buf.length) { throw new Error('OPACK data cut short'); }
  }

  function take(n) {
    need(n);
    var out = buf.slice(pos, pos + n);
    pos += n;
    return out;
  }

  function number(size) { return readLE(take(size), 0, size); }

  /* An integer, signed as Apple writes it, always in the fewest bytes. A negative value that fits in
     fewer bytes than it came in is therefore not Apple's: it is pyatv's unsigned form, read as such,
     so that pyatv gets its own number back. */
  function integer(size) {
    var b = take(size);
    if (size === 8) { return b.readInt32LE(4) * 4294967296 + b.readUInt32LE(0); }
    var v = b.readIntLE(0, size);
    var shortest = size === 1 ? v === -1 : size === 2 ? v >= -0x80 : v >= -0x8000;
    return v < 0 && shortest ? v + Math.pow(256, size) : v;
  }

  /* Later references point into the list of distinct values seen so far. */
  function remember(kind, value) {
    /* Apple's writer gives no place in the list to an empty text, nor to bytes of length 0 or 1. */
    if ((kind === 's' && !value.length) || (kind === 'b' && value.length < 2)) { return value; }
    var key = kind + ':' + (Buffer.isBuffer(value) ? value.toString('hex') : String(value));
    if (!seenKeys.hasOwnProperty(key)) {
      seenKeys[key] = true;
      seen.push(value);
    }
    return value;
  }

  function reference(index) {
    if (index >= seen.length) { throw new Error('OPACK reference out of range'); }
    var value = seen[index];
    /* The bytes it stands for, and never nothing: an empty value costs 1. */
    referenced += Buffer.isBuffer(value) ? value.length || 1 : typeof value === 'string' ? Buffer.byteLength(value) || 1 : 8;
    if (referenced > MAX_REFERENCED) { throw new Error('OPACK references would expand past ' + MAX_REFERENCED); }
    return value;
  }

  function container(tag) {
    var isDict = (tag & 0xf0) === 0xe0;
    var count = tag & 15;
    /* No prototype: a key from the wire such as __proto__ is then an ordinary key. */
    var out = isDict ? Object.create(null) : [];
    var i = 0;
    var key;
    depth += 1;
    if (depth > 16) { throw new Error('OPACK nested too deep'); }
    while (true) {
      if (count === 15) {
        need(1);
        if (buf[pos] === 3) { pos += 1; break; }
      } else if (i >= count) {
        break;
      }
      if (isDict) {
        key = value();
        if (typeof key !== 'string' && typeof key !== 'number') { throw new Error('OPACK key is not a text or a number'); }
        out[key] = value();
      } else {
        out.push(value());
      }
      i += 1;
    }
    depth -= 1;
    return out;
  }

  function value() {
    var tag = take(1)[0];
    var size;
    if (tag === 1) { return true; }
    if (tag === 2) { return false; }
    if (tag === 4) { return null; }
    if (tag === 5) { return remember('u', take(16)); }
    if (tag === 6) { return remember('t', number(8)); }
    if (tag >= 0x07 && tag <= 0x2f) { return tag - 8; }
    if (tag === 0x35) { return remember('f', take(4).readFloatLE(0)); }
    if (tag === 0x36) { return remember('f', take(8).readDoubleLE(0)); }
    if (tag >= 0x30 && tag <= 0x33) { return remember('i' + tag, integer(1 << (tag & 3))); }
    if (tag >= 0x40 && tag <= 0x60) { return remember('s', take(tag - 0x40).toString('utf8')); }
    if (tag >= 0x61 && tag <= 0x64) { size = number(tag & 15); return remember('s', take(size).toString('utf8')); }
    if (tag >= 0x70 && tag <= 0x90) { return remember('b', take(tag - 0x70)); }
    if (tag >= 0x91 && tag <= 0x94) { size = number(1 << ((tag & 15) - 1)); return remember('b', take(size)); }
    if (tag >= 0xa0 && tag <= 0xc0) { return reference(tag - 0xa0); }
    if (tag >= 0xc1 && tag <= 0xc4) { return reference(number(tag - 0xc0)); }
    if ((tag & 0xf0) === 0xd0 || (tag & 0xf0) === 0xe0) { return container(tag); }
    throw new Error('OPACK tag not known: 0x' + tag.toString(16));
  }

  return value();
}

module.exports.pack = pack;
module.exports.unpack = unpack;
