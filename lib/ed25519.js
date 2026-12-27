/* Ed25519 sign and verify (RFC 8032) in plain ES5, after the public-domain TweetNaCl; SHA-512
   comes from Node. */
var crypto = require('crypto');
var field = require('./x25519.js').field;

var gf = field.gf;
var swap = field.swap;
var packed = field.packed;
var add = field.add;
var sub = field.sub;
var mul = field.mul;
var sqr = field.sqr;
var invert = field.invert;

var gf0 = gf();
var gf1 = gf([1]);
var D = gf([0x78a3, 0x1359, 0x4dca, 0x75eb, 0xd8ab, 0x4141, 0x0a4d, 0x0070, 0xe898, 0x7779, 0x4079, 0x8cc7, 0xfe73, 0x2b6f, 0x6cee, 0x5203]);
var D2 = gf([0xf159, 0x26b2, 0x9b94, 0xebd6, 0xb156, 0x8283, 0x149a, 0x00e0, 0xd130, 0xeef3, 0x80f2, 0x198e, 0xfce7, 0x56df, 0xd9dc, 0x2406]);
var X = gf([0xd51a, 0x8f25, 0x2d60, 0xc956, 0xa7b2, 0x9525, 0xc760, 0x692c, 0xdc5c, 0xfdd6, 0xe231, 0xc0a4, 0x53fe, 0xcd6e, 0x36d3, 0x2169]);
var Y = gf([0x6658, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666]);
var I = gf([0xa0b0, 0x4a0e, 0x1b27, 0xc4ee, 0xe478, 0xad2f, 0x1806, 0x2f43, 0xd7a7, 0x3dfb, 0x0099, 0x2b4d, 0xdf0b, 0x4fc1, 0x2480, 0x2b83]);
var L = [0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10];

function sha512() {
  var h = crypto.createHash('sha512');
  var i;
  for (i = 0; i < arguments.length; i += 1) { h.update(arguments[i]); }
  return new Buffer(h.digest('hex'), 'hex');
}

function set(r, a) {
  var i;
  for (i = 0; i < 16; i += 1) { r[i] = a[i] | 0; }
}

/* a^((p-5)/8) */
function pow2523(o, i) {
  var c = gf();
  var a;
  for (a = 0; a < 16; a += 1) { c[a] = i[a]; }
  for (a = 250; a >= 0; a -= 1) {
    sqr(c, c);
    if (a !== 1) { mul(c, c, i); }
  }
  for (a = 0; a < 16; a += 1) { o[a] = c[a]; }
}

function point() { return [gf(), gf(), gf(), gf()]; }

function addPoint(p, q) {
  var a = gf();
  var b = gf();
  var c = gf();
  var d = gf();
  var e = gf();
  var f = gf();
  var g = gf();
  var h = gf();
  var t = gf();
  sub(a, p[1], p[0]);
  sub(t, q[1], q[0]);
  mul(a, a, t);
  add(b, p[0], p[1]);
  add(t, q[0], q[1]);
  mul(b, b, t);
  mul(c, p[3], q[3]);
  mul(c, c, D2);
  mul(d, p[2], q[2]);
  add(d, d, d);
  sub(e, b, a);
  sub(f, d, c);
  add(g, d, c);
  add(h, b, a);
  mul(p[0], e, f);
  mul(p[1], h, g);
  mul(p[2], g, f);
  mul(p[3], e, h);
}

function swapPoint(p, q, b) {
  var i;
  for (i = 0; i < 4; i += 1) { swap(p[i], q[i], b); }
}

function parity(a) { return packed(a)[0] & 1; }

function packPoint(p) {
  var tx = gf();
  var ty = gf();
  var zi = gf();
  invert(zi, p[2]);
  mul(tx, p[0], zi);
  mul(ty, p[1], zi);
  var r = packed(ty);
  r[31] ^= parity(tx) << 7;
  return r;
}

/* p = s * q; q is consumed. */
function scalarMult(p, q, s) {
  var i;
  var b;
  set(p[0], gf0);
  set(p[1], gf1);
  set(p[2], gf1);
  set(p[3], gf0);
  for (i = 255; i >= 0; i -= 1) {
    b = (s[(i / 8) | 0] >> (i & 7)) & 1;
    swapPoint(p, q, b);
    addPoint(q, p);
    addPoint(p, p);
    swapPoint(p, q, b);
  }
}

function scalarBase(p, s) {
  var q = point();
  set(q[0], X);
  set(q[1], Y);
  set(q[2], gf1);
  mul(q[3], X, Y);
  scalarMult(p, q, s);
}

function reduceInto(r, x) {
  var carry;
  var i;
  var j;
  for (i = 63; i >= 32; i -= 1) {
    carry = 0;
    for (j = i - 32; j < i - 12; j += 1) {
      x[j] += carry - 16 * x[i] * L[j - (i - 32)];
      carry = Math.floor((x[j] + 128) / 256);
      x[j] -= carry * 256;
    }
    x[j] += carry;
    x[i] = 0;
  }
  carry = 0;
  for (j = 0; j < 32; j += 1) {
    x[j] += carry - (x[31] >> 4) * L[j];
    carry = x[j] >> 8;
    x[j] &= 255;
  }
  for (j = 0; j < 32; j += 1) { x[j] -= carry * L[j]; }
  for (i = 0; i < 32; i += 1) {
    x[i + 1] += x[i] >> 8;
    r[i] = x[i] & 255;
  }
}

/* A 64-byte value modulo the group order L, as 32 bytes. */
function reduce(h) {
  var x = new Float64Array(64);
  var i;
  var r = new Buffer(32);
  for (i = 0; i < 64; i += 1) { x[i] = h[i]; }
  reduceInto(r, x);
  return r;
}

function expand(seed) {
  var d = sha512(seed);
  d[0] &= 248;
  d[31] &= 127;
  d[31] |= 64;
  return d;
}

function publicKey(seed) {
  var d = expand(seed);
  var p = point();
  scalarBase(p, d.slice(0, 32));
  return packPoint(p);
}

function sign(seed, message) {
  var d = expand(seed);
  var pk = publicKey(seed);
  var r = reduce(sha512(d.slice(32, 64), message));
  var p = point();
  scalarBase(p, r);
  var encodedR = packPoint(p);
  var h = reduce(sha512(encodedR, pk, message));
  var x = new Float64Array(64);
  var i;
  var j;
  for (i = 0; i < 32; i += 1) { x[i] = r[i]; }
  for (i = 0; i < 32; i += 1) {
    for (j = 0; j < 32; j += 1) { x[i + j] += h[i] * d[j]; }
  }
  var s = new Buffer(32);
  reduceInto(s, x);
  return Buffer.concat([encodedR, s]);
}

function equalField(a, b) {
  var x = packed(a);
  var y = packed(b);
  var diff = 0;
  var i;
  for (i = 0; i < 32; i += 1) { diff |= x[i] ^ y[i]; }
  return diff === 0;
}

/* y is the 255 bits under the sign bit; RFC 8032 section 5.1.3 refuses y >= p = 2^255 - 19. */
function belowPrime(p) {
  var i;
  if ((p[31] & 0x7f) !== 0x7f) { return true; }
  for (i = 30; i >= 1; i -= 1) {
    if (p[i] !== 0xff) { return true; }
  }
  return p[0] < 0xed;
}

/* The negated public point, or false when the 32 bytes are not a point as RFC 8032 decodes it. */
function unpackNegated(r, p) {
  var t = gf();
  var chk = gf();
  var num = gf();
  var den = gf();
  var den2 = gf();
  var den4 = gf();
  var den6 = gf();
  if (!belowPrime(p)) { return false; }
  set(r[2], gf1);
  field.unpack(r[1], p);
  sqr(num, r[1]);
  mul(den, num, D);
  sub(num, num, r[2]);
  add(den, r[2], den);
  sqr(den2, den);
  sqr(den4, den2);
  mul(den6, den4, den2);
  mul(t, den6, num);
  mul(t, t, den);
  pow2523(t, t);
  mul(t, t, num);
  mul(t, t, den);
  mul(t, t, den);
  mul(r[0], t, den);
  sqr(chk, r[0]);
  mul(chk, chk, den);
  if (!equalField(chk, num)) { mul(r[0], r[0], I); }
  sqr(chk, r[0]);
  mul(chk, chk, den);
  if (!equalField(chk, num)) { return false; }
  /* x = 0 has no negative: the sign bit is then refused (section 5.1.3 step 4). */
  if ((p[31] >> 7) === 1 && equalField(r[0], gf0)) { return false; }
  if (parity(r[0]) === (p[31] >> 7)) { sub(r[0], gf0, r[0]); }
  mul(r[3], r[0], r[1]);
  return true;
}

/* RFC 8032 section 5.1.7 requires 0 <= s < L. */
function belowOrder(s) {
  var i;
  for (i = 31; i >= 0; i -= 1) {
    if (s[i] !== L[i]) { return s[i] < L[i]; }
  }
  return false;
}

function verify(pk, message, signature) {
  if (!pk || pk.length !== 32 || !signature || signature.length !== 64) { return false; }
  if (!belowOrder(signature.slice(32, 64))) { return false; }
  var q = point();
  if (!unpackNegated(q, pk)) { return false; }
  var h = reduce(sha512(signature.slice(0, 32), pk, message));
  var p = point();
  scalarMult(p, q, h);
  var b = point();
  scalarBase(b, signature.slice(32, 64));
  addPoint(p, b);
  var t = packPoint(p);
  var diff = 0;
  var i;
  for (i = 0; i < 32; i += 1) { diff |= t[i] ^ signature[i]; }
  return diff === 0;
}

module.exports.publicKey = publicKey;
module.exports.sign = sign;
module.exports.verify = verify;
