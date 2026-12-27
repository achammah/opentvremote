/* Modular arithmetic for SRP on Node 4.4.3 (no BigInt). Montgomery's way for any base: numbers are arrays of 15-bit
   limbs, least significant first. Values go in and out as Buffers. */

function fromBuffer(buf, n) {
  var out = [];
  var acc = 0;
  var bits = 0;
  var i;
  for (i = buf.length - 1; i >= 0; i -= 1) {
    acc |= buf[i] << bits;
    bits += 8;
    if (bits >= 15) {
      out.push(acc & 0x7fff);
      acc >>= 15;
      bits -= 15;
    }
  }
  out.push(acc);
  while (out.length < n) { out.push(0); }
  return out.slice(0, n);
}

function toBuffer(a, size) {
  var out = new Buffer(size);
  var acc = 0;
  var bits = 0;
  var pos = size - 1;
  var i;
  out.fill(0);
  for (i = 0; i < a.length; i += 1) {
    acc |= a[i] << bits;
    bits += 15;
    while (bits >= 8 && pos >= 0) {
      out[pos] = acc & 255;
      pos -= 1;
      acc >>= 8;
      bits -= 8;
    }
  }
  if (pos >= 0) { out[pos] = acc & 255; }
  return out;
}

function geq(a, b) {
  var i;
  for (i = a.length - 1; i >= 0; i -= 1) {
    if (a[i] !== b[i]) { return a[i] > b[i]; }
  }
  return true;
}

function subtract(a, b) {
  var borrow = 0;
  var i;
  var v;
  for (i = 0; i < a.length; i += 1) {
    v = a[i] - b[i] - borrow;
    borrow = v < 0 ? 1 : 0;
    a[i] = v & 0x7fff;
  }
}

/* Montgomery product a*b/R mod m, with R = 2^(15*n). */
function montMul(a, b, m, mInv) {
  var n = m.length;
  var t = [];
  var i;
  var j;
  var carry;
  var v;
  var u;
  var ai;
  for (i = 0; i <= n + 1; i += 1) { t.push(0); }
  for (i = 0; i < n; i += 1) {
    ai = a[i];
    carry = 0;
    for (j = 0; j < n; j += 1) {
      v = t[j] + ai * b[j] + carry;
      t[j] = v & 0x7fff;
      carry = v >>> 15;
    }
    v = t[n] + carry;
    t[n] = v & 0x7fff;
    t[n + 1] = v >>> 15;
    u = (t[0] * mInv) & 0x7fff;
    carry = (t[0] + u * m[0]) >>> 15;
    for (j = 1; j < n; j += 1) {
      v = t[j] + u * m[j] + carry;
      t[j - 1] = v & 0x7fff;
      carry = v >>> 15;
    }
    v = t[n] + carry;
    t[n - 1] = v & 0x7fff;
    t[n] = t[n + 1] + (v >>> 15);
  }
  var over = t[n];
  var r = t.slice(0, n);
  if (over || geq(r, m)) { subtract(r, m); }
  return r;
}

/* A context for one odd modulus, given as a Buffer whose first byte is not zero. */
function context(modulus) {
  var size = modulus.length;
  var n = Math.ceil(size * 8 / 15);
  var m = fromBuffer(modulus, n);
  var inv = 1;
  var i;
  var j;
  var carry;
  var v;
  for (i = 0; i < 4; i += 1) { inv = (inv * (2 - m[0] * inv)) & 0x7fff; }
  var mInv = (0x8000 - inv) & 0x7fff;
  /* one = R mod m and r2 = R^2 mod m, by repeated doubling */
  var x = fromBuffer(new Buffer([1]), n + 1);
  var wide = m.concat([0]);
  var one;
  for (i = 1; i <= 30 * n; i += 1) {
    carry = 0;
    for (j = 0; j <= n; j += 1) {
      v = x[j] * 2 + carry;
      x[j] = v & 0x7fff;
      carry = v >>> 15;
    }
    if (geq(x, wide)) { subtract(x, wide); }
    if (i === 15 * n) { one = x.slice(0, n); }
  }
  var r2 = x.slice(0, n);
  var unit = fromBuffer(new Buffer([1]), n);

  /* value mod m for any value below R, in Montgomery form */
  function enter(buf) { return montMul(fromBuffer(buf, n), r2, m, mInv); }
  function leave(a) { return toBuffer(montMul(a, unit, m, mInv), size); }

  return {
    modPow: function (base, exponent) {
      var b = enter(base);
      var acc = one;
      var k;
      var bit;
      for (k = 0; k < exponent.length; k += 1) {
        for (bit = 7; bit >= 0; bit -= 1) {
          acc = montMul(acc, acc, m, mInv);
          if ((exponent[k] >> bit) & 1) { acc = montMul(acc, b, m, mInv); }
        }
      }
      return leave(acc);
    },
    mulMod: function (a, b) {
      return leave(montMul(enter(a), enter(b), m, mInv));
    },
    addMod: function (a, b) {
      var av = fromBuffer(a, n + 1);
      var bv = fromBuffer(b, n + 1);
      var c = 0;
      var k;
      var s;
      for (k = 0; k <= n; k += 1) {
        s = av[k] + bv[k] + c;
        av[k] = s & 0x7fff;
        c = s >>> 15;
      }
      while (geq(av, wide)) { subtract(av, wide); }
      return toBuffer(av.slice(0, n), size);
    }
  };
}

module.exports.context = context;
