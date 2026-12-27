/* ChaCha20-Poly1305 (RFC 7539) in plain ES5: Node 4.4.3 does not have it. */

function rotl(v, n) { return (v << n) | (v >>> (32 - n)); }

function quarter(x, a, b, c, d) {
  x[a] = (x[a] + x[b]) | 0; x[d] = rotl(x[d] ^ x[a], 16);
  x[c] = (x[c] + x[d]) | 0; x[b] = rotl(x[b] ^ x[c], 12);
  x[a] = (x[a] + x[b]) | 0; x[d] = rotl(x[d] ^ x[a], 8);
  x[c] = (x[c] + x[d]) | 0; x[b] = rotl(x[b] ^ x[c], 7);
}

function block(key, counter, nonce) {
  var s = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];
  var i;
  for (i = 0; i < 8; i += 1) { s.push(key.readInt32LE(i * 4)); }
  s.push(counter | 0);
  for (i = 0; i < 3; i += 1) { s.push(nonce.readInt32LE(i * 4)); }
  var x = s.slice(0);
  for (i = 0; i < 10; i += 1) {
    quarter(x, 0, 4, 8, 12);
    quarter(x, 1, 5, 9, 13);
    quarter(x, 2, 6, 10, 14);
    quarter(x, 3, 7, 11, 15);
    quarter(x, 0, 5, 10, 15);
    quarter(x, 1, 6, 11, 12);
    quarter(x, 2, 7, 8, 13);
    quarter(x, 3, 4, 9, 14);
  }
  var out = new Buffer(64);
  for (i = 0; i < 16; i += 1) { out.writeInt32LE((x[i] + s[i]) | 0, i * 4); }
  return out;
}

function xorStream(key, counter, nonce, data) {
  var out = new Buffer(data.length);
  var i;
  var j;
  var ks;
  for (i = 0; i < data.length; i += 64) {
    ks = block(key, counter + i / 64, nonce);
    for (j = 0; j < 64 && i + j < data.length; j += 1) { out[i + j] = data[i + j] ^ ks[j]; }
  }
  return out;
}

/* Poly1305 on 10 limbs of 13 bits; every intermediate stays far below 2^53. */
function limbs(buf16, extra) {
  var out = [];
  var acc = 0;
  var bits = 0;
  var i;
  for (i = 0; i < 16; i += 1) {
    acc += buf16[i] * Math.pow(2, bits);
    bits += 8;
    while (bits >= 13) {
      out.push(acc % 8192);
      acc = Math.floor(acc / 8192);
      bits -= 13;
    }
  }
  out.push(acc + extra * Math.pow(2, bits));
  return out;
}

function carryLimbs(h) {
  var i;
  var c = 0;
  var v;
  for (i = 0; i < 10; i += 1) {
    v = h[i] + c;
    h[i] = v % 8192;
    c = Math.floor(v / 8192);
  }
  /* 2^130 = 5 modulo 2^130 - 5 */
  v = h[0] + c * 5;
  h[0] = v % 8192;
  h[1] += Math.floor(v / 8192);
}

function poly1305(key, message) {
  var rb = new Buffer(16);
  key.copy(rb, 0, 0, 16);
  rb[3] &= 15; rb[7] &= 15; rb[11] &= 15; rb[15] &= 15;
  rb[4] &= 252; rb[8] &= 252; rb[12] &= 252;
  var r = limbs(rb, 0);
  var h = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  var chunk = new Buffer(16);
  var at;
  var len;
  var n;
  var d;
  var i;
  var j;
  for (at = 0; at < message.length; at += 16) {
    len = Math.min(16, message.length - at);
    chunk.fill(0);
    message.copy(chunk, 0, at, at + len);
    if (len < 16) { chunk[len] = 1; }
    n = limbs(chunk, len === 16 ? 1 : 0);
    for (i = 0; i < 10; i += 1) { h[i] += n[i]; }
    d = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (i = 0; i < 10; i += 1) {
      for (j = 0; j < 10; j += 1) {
        if (i + j < 10) { d[i + j] += h[i] * r[j]; } else { d[i + j - 10] += 5 * h[i] * r[j]; }
      }
    }
    h = d;
    carryLimbs(h);
  }
  carryLimbs(h);
  carryLimbs(h);
  /* h - p when h >= p: add 5 and see whether bit 130 comes out */
  var g = h.slice(0);
  var c = 5;
  var v;
  for (i = 0; i < 10; i += 1) {
    v = g[i] + c;
    g[i] = v % 8192;
    c = Math.floor(v / 8192);
  }
  if (c > 0) { h = g; }
  var tag = new Buffer(16);
  var acc = 0;
  var bits = 0;
  var pos = 0;
  var carry = 0;
  for (i = 0; i < 10 && pos < 16; i += 1) {
    acc += h[i] * Math.pow(2, bits);
    bits += 13;
    while (bits >= 8 && pos < 16) {
      v = (acc % 256) + key[16 + pos] + carry;
      tag[pos] = v & 255;
      carry = v >> 8;
      acc = Math.floor(acc / 256);
      bits -= 8;
      pos += 1;
    }
  }
  return tag;
}

function le64(n) {
  var b = new Buffer(8);
  b.writeUInt32LE(n % 4294967296, 0);
  b.writeUInt32LE(Math.floor(n / 4294967296), 4);
  return b;
}

function padding(n) {
  var b = new Buffer((16 - (n % 16)) % 16);
  b.fill(0);
  return b;
}

function tagFor(key, nonce, aad, cipherText) {
  var otk = block(key, 0, nonce).slice(0, 32);
  return poly1305(otk, Buffer.concat([aad, padding(aad.length), cipherText, padding(cipherText.length),
    le64(aad.length), le64(cipherText.length)]));
}

/* A nonce shorter than 12 bytes is padded with leading zeros (pyatv support/chacha20.py). */
function fullNonce(nonce) {
  var out = new Buffer(12);
  out.fill(0);
  nonce.copy(out, 12 - nonce.length);
  return out;
}

function encrypt(key, nonce, plain, aad) {
  var n = fullNonce(nonce);
  var body = xorStream(key, 1, n, plain);
  return Buffer.concat([body, tagFor(key, n, aad || new Buffer(0), body)]);
}

/* Throws when the tag does not match. */
function decrypt(key, nonce, sealed, aad) {
  if (!sealed || sealed.length < 16) { throw new Error('message shorter than its tag'); }
  var n = fullNonce(nonce);
  var body = sealed.slice(0, sealed.length - 16);
  var tag = sealed.slice(sealed.length - 16);
  var expected = tagFor(key, n, aad || new Buffer(0), body);
  var diff = 0;
  var i;
  for (i = 0; i < 16; i += 1) { diff |= expected[i] ^ tag[i]; }
  if (diff !== 0) { throw new Error('ChaCha20-Poly1305 tag mismatch'); }
  return xorStream(key, 1, n, body);
}

module.exports.encrypt = encrypt;
module.exports.decrypt = decrypt;
module.exports.poly1305 = poly1305;
