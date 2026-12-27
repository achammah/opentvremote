/* The limits of the two readers of outside data (binary property list, OPACK).
   PAIR_LIB points at another copy of lib/ (used by the planted-fault runs). */
var path = require('path');
var childProcess = require('child_process');


var lib = process.env.PAIR_LIB || path.join(__dirname, '..', 'lib');
var bplist = require(path.join(lib, 'bplist.js'));
var opack = require(path.join(lib, 'opack.js'));
var failures = 0;
var count = 0;

function check(name, fn) {
  count += 1;
  var ok = false;
  var note = '';
  try {
    var out = fn();
    ok = out === true || (out && out.ok);
    note = out && out.note ? ' - ' + out.note : '';
  } catch (e) {
    note = ' threw: ' + e.message;
  }
  if (!ok) { failures += 1; }
  console.log((ok ? 'PASS ' : 'FAIL ') + name + note);
}

function error(fn) {
  try { fn(); } catch (e) { return e.message; }
  return null;
}

/* objects: Buffers already encoded; object 0 is the top one; offsets are 2 bytes, references 1. */
function plist(objects) {
  var at = 8;
  var table = new Buffer(objects.length * 2);
  objects.forEach(function (o, i) { table.writeUInt16BE(at, i * 2); at += o.length; });
  var trailer = new Buffer(32);
  trailer.fill(0);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeUInt32BE(objects.length, 12);
  trailer.writeUInt32BE(at, 28);
  return Buffer.concat([new Buffer('bplist00')].concat(objects, [table, trailer]));
}

console.log('node ' + process.version);

/* One long text named 8000 times by one array, in under 64 KB (the independent check's list). */
function amplified() {
  var n = 8000;
  var s = 56000;
  var refs = new Buffer(n);
  refs.fill(1);
  var text = new Buffer(s);
  text.fill(0);
  return plist([Buffer.concat([new Buffer([0xaf, 0x11, n >> 8, n & 255]), refs]),
    Buffer.concat([new Buffer([0x6f, 0x11, (s / 2) >> 8, (s / 2) & 255]), text])]);
}

check('property list: one long text named 8000 times is refused within 200 ms and 20 MB', function () {
  var data = amplified();
  var before = process.memoryUsage().rss;
  var t0 = Date.now();
  var message = error(function () { bplist.parse(data); });
  var ms = Date.now() - t0;
  var mb = Math.round((process.memoryUsage().rss - before) / 1048576);
  return { ok: message !== null && ms < 200 && mb < 20,
    note: data.length + ' bytes, ' + (message || 'READ') + ', ' + ms + ' ms, ' + mb + ' MB more' };
});

/* One object named 8000 times by one array, in under 64 KB. */
function named(object) {
  var refs = new Buffer(8000);
  refs.fill(1);
  return plist([Buffer.concat([new Buffer([0xaf, 0x11, 8000 >> 8, 8000 & 255]), refs]), object]);
}

/* A marker, then an integer of 2^power bytes that is all zero: a number, or an empty length. */
function padded(marker, power) {
  var zeros = new Buffer(1 << power);
  zeros.fill(0);
  return Buffer.concat([new Buffer(marker === null ? [0x10 | power] : [marker, 0x10 | power]), zeros]);
}

[['one 32768-byte integer', padded(null, 15)],
  ['one empty text with a 32768-byte length field', padded(0x5f, 15)],
  ['one 16384-byte integer', padded(null, 14)],
  ['one 4096-byte integer', padded(null, 12)],
  /* Within the size limits: only the charge for every byte read refuses it. */
  ['one 16-byte integer', padded(null, 4)],
  ['one empty byte string with a 32768-byte length field', padded(0x4f, 15)],
  ['one empty array with a 32768-byte length field', padded(0xaf, 15)],
  ['one empty dictionary with a 16384-byte length field', padded(0xdf, 14)]].forEach(function (c) {
  check('property list: ' + c[0] + ' named 8000 times is refused', function () {
    var data = named(c[1]);
    var t0 = Date.now();
    var message = error(function () { bplist.parse(data); });
    return { ok: message !== null, note: data.length + ' bytes, ' + (message || 'READ') + ', ' + (Date.now() - t0) + ' ms' };
  });
});

check('property list: an array that holds itself is refused as a loop', function () {
  var message = error(function () { bplist.parse(plist([new Buffer([0xa1, 0])])); });
  return { ok: /loops/.test(message || ''), note: message };
});

check('property list: a dictionary key that is not a text is refused', function () {
  var message = error(function () { bplist.parse(plist([new Buffer([0xd1, 1, 1]), new Buffer([0x10, 7])])); });
  return { ok: message !== null, note: message };
});

check('property list: keyboard archives of 1024 characters and of 2000 are read', function () {
  var U = bplist.Uid;
  return [1024, 2000].every(function (n) {
    var text = new Array(n + 1).join('é');
    var back = bplist.parse(bplist.write({ $top: { textOperations: new U(1) },
      $objects: ['$null', { keyboardOutput: new U(2), textToAssert: new U(3) }, { insertionText: new U(3) }, text] }));
    return bplist.archiveProperty(back, ['textOperations', 'textToAssert']) === text &&
      bplist.archiveProperty(back, ['textOperations', 'keyboardOutput', 'insertionText']) === text;
  });
});

function nested(depth) {
  var out = [new Buffer([0x09])];
  var i;
  for (i = 0; i < depth; i += 1) { out.unshift(new Buffer([0xd1])); }
  return Buffer.concat(out);
}

check('OPACK: 16 levels are read and 17 are refused', function () {
  var message = error(function () { opack.unpack(nested(17)); });
  return { ok: error(function () { opack.unpack(nested(16)); }) === null && /too deep/.test(message || ''), note: message };
});

check('OPACK: references cannot expand a 64 KB message beyond the bound', function () {
  var body = new Buffer(30000);
  body.fill(0x61);
  var refs = new Buffer(30000);
  refs.fill(0xa0);
  var data = Buffer.concat([new Buffer([0xdf, 0x62, 0x30, 0x75]), body, refs, new Buffer([0x03])]);
  var message = error(function () { opack.unpack(data); });
  return { ok: /expand/.test(message || ''), note: message || 'READ' };
});

check('OPACK: a message with repeated values and references is read', function () {
  var data = Buffer.concat([new Buffer([0xd3, 0x42, 0x61, 0x62, 0xa0, 0xa0])]);
  var out = opack.unpack(data);
  return out.length === 3 && out[2] === 'ab' &&
    opack.unpack(opack.pack({ _i: '_tiC', _c: { _tiD: new Buffer(4000) } }))._c._tiD.length === 4000;
});

console.log(count - failures + ' of ' + count + ' parser checks passed');
process.exit(failures ? 1 : 0);
