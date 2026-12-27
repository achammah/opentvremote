/* X25519 (RFC 7748) in plain ES5, and the field arithmetic modulo 2^255-19 that ed25519.js
   shares. Field elements are 16 limbs of 16 bits, the layout of the public-domain TweetNaCl. */

function gf(init) {
  var r = new Float64Array(16);
  var i;
  if (init) { for (i = 0; i < init.length; i += 1) { r[i] = init[i]; } }
  return r;
}

var A24 = gf([0xdb41, 1]);

function car(o) {
  var i;
  var v;
  var c = 1;
  for (i = 0; i < 16; i += 1) {
    v = o[i] + c + 65535;
    c = Math.floor(v / 65536);
    o[i] = v - c * 65536;
  }
  o[0] += c - 1 + 37 * (c - 1);
}

/* Swaps p and q when b is 1, without a branch on b. */
function swap(p, q, b) {
  var c = ~(b - 1);
  var i;
  var t;
  for (i = 0; i < 16; i += 1) {
    t = c & (p[i] ^ q[i]);
    p[i] ^= t;
    q[i] ^= t;
  }
}

function packed(n) {
  var o = new Buffer(32);
  var i;
  var j;
  var b;
  var m = gf();
  var t = gf();
  for (i = 0; i < 16; i += 1) { t[i] = n[i]; }
  car(t);
  car(t);
  car(t);
  for (j = 0; j < 2; j += 1) {
    m[0] = t[0] - 0xffed;
    for (i = 1; i < 15; i += 1) {
      m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1);
      m[i - 1] &= 0xffff;
    }
    m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
    b = (m[15] >> 16) & 1;
    m[14] &= 0xffff;
    swap(t, m, 1 - b);
  }
  for (i = 0; i < 16; i += 1) {
    o[2 * i] = t[i] & 0xff;
    o[2 * i + 1] = t[i] >> 8;
  }
  return o;
}

function unpack(o, n) {
  var i;
  for (i = 0; i < 16; i += 1) { o[i] = n[2 * i] + (n[2 * i + 1] << 8); }
  o[15] &= 0x7fff;
}

function add(o, a, b) {
  var i;
  for (i = 0; i < 16; i += 1) { o[i] = a[i] + b[i]; }
}

function sub(o, a, b) {
  var i;
  for (i = 0; i < 16; i += 1) { o[i] = a[i] - b[i]; }
}

function mul(o, a, b) {
  var t = new Float64Array(31);
  var i;
  var j;
  for (i = 0; i < 16; i += 1) {
    for (j = 0; j < 16; j += 1) { t[i + j] += a[i] * b[j]; }
  }
  for (i = 0; i < 15; i += 1) { t[i] += 38 * t[i + 16]; }
  for (i = 0; i < 16; i += 1) { o[i] = t[i]; }
  car(o);
  car(o);
}

function sqr(o, a) { mul(o, a, a); }

/* a^(p-2) */
function invert(o, i) {
  var c = gf();
  var a;
  for (a = 0; a < 16; a += 1) { c[a] = i[a]; }
  for (a = 253; a >= 0; a -= 1) {
    sqr(c, c);
    if (a !== 2 && a !== 4) { mul(c, c, i); }
  }
  for (a = 0; a < 16; a += 1) { o[a] = c[a]; }
}

function x25519(scalar, point) {
  var z = new Buffer(32);
  var x = gf();
  var a = gf();
  var b = gf();
  var c = gf();
  var d = gf();
  var e = gf();
  var f = gf();
  var r;
  var i;
  if (scalar.length !== 32 || point.length !== 32) { throw new Error('x25519 needs 32-byte inputs'); }
  scalar.copy(z);
  z[31] = (z[31] & 127) | 64;
  z[0] &= 248;
  unpack(x, point);
  for (i = 0; i < 16; i += 1) { b[i] = x[i]; }
  a[0] = 1;
  d[0] = 1;
  for (i = 254; i >= 0; i -= 1) {
    r = (z[i >>> 3] >>> (i & 7)) & 1;
    swap(a, b, r);
    swap(c, d, r);
    add(e, a, c);
    sub(a, a, c);
    add(c, b, d);
    sub(b, b, d);
    sqr(d, e);
    sqr(f, a);
    mul(a, c, a);
    mul(c, b, e);
    add(e, a, c);
    sub(a, a, c);
    sqr(b, a);
    sub(c, d, f);
    mul(a, c, A24);
    add(a, a, d);
    mul(c, c, a);
    mul(a, d, f);
    mul(d, b, x);
    sqr(b, e);
    swap(a, b, r);
    swap(c, d, r);
  }
  invert(c, c);
  mul(a, a, c);
  return packed(a);
}

var NINE = new Buffer(32);
NINE.fill(0);
NINE[0] = 9;

module.exports.x25519 = x25519;
module.exports.publicKey = function (scalar) { return x25519(scalar, NINE); };
module.exports.field = { gf: gf, car: car, swap: swap, packed: packed, unpack: unpack, add: add, sub: sub,
  mul: mul, sqr: sqr, invert: invert };
