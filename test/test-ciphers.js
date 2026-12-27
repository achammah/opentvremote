/* Every cipher part against its published test values.
   PAIR_LIB points at another copy of lib/ (used by the planted-fault runs). */
var path = require('path');
var childProcess = require('child_process');


var lib = process.env.PAIR_LIB || path.join(__dirname, '..', 'lib');
var vectors = require('./vectors.json');
var failures = 0;
var count = 0;

function load(name) { return require(path.join(lib, name)); }
function hex(s) { return new Buffer(s, 'hex'); }

function check(name, fn) {
  count += 1;
  var ok = false;
  var note = '';
  try {
    var t0 = Date.now();
    ok = fn() === true;
    note = ' (' + (Date.now() - t0) + ' ms)';
  } catch (e) {
    note = ' threw: ' + e.message;
  }
  if (!ok) { failures += 1; }
  console.log((ok ? 'PASS ' : 'FAIL ') + name + note);
}

function throws(fn) {
  try { fn(); } catch (e) { return true; }
  return false;
}

function flip(buf, at) {
  var out = new Buffer(buf.length);
  buf.copy(out);
  out[at] ^= 1;
  return out;
}

console.log('node ' + process.version);

var chacha = load('chacha20poly1305.js');
var c = vectors.chacha;
check('ChaCha20-Poly1305 encrypt, ' + vectors.sources.chacha, function () {
  return chacha.encrypt(hex(c.key), hex(c.nonce), hex(c.plain), hex(c.aad)).toString('hex') === c.cipher + c.tag;
});
check('ChaCha20-Poly1305 decrypt, ' + vectors.sources.chacha, function () {
  return chacha.decrypt(hex(c.key), hex(c.nonce), hex(c.cipher + c.tag), hex(c.aad)).toString('hex') === c.plain;
});
check('ChaCha20-Poly1305 refuses a changed tag', function () {
  var sealed = hex(c.cipher + c.tag);
  return throws(function () { chacha.decrypt(hex(c.key), hex(c.nonce), flip(sealed, sealed.length - 1), hex(c.aad)); });
});
check('ChaCha20-Poly1305 refuses a changed text and changed extra data', function () {
  var sealed = hex(c.cipher + c.tag);
  return throws(function () { chacha.decrypt(hex(c.key), hex(c.nonce), flip(sealed, 0), hex(c.aad)); }) &&
    throws(function () { chacha.decrypt(hex(c.key), hex(c.nonce), sealed, flip(hex(c.aad), 0)); });
});

var x = load('x25519.js');
vectors.x25519.forEach(function (v, i) {
  check('X25519 RFC 7748 5.2 vector ' + (i + 1), function () {
    return x.x25519(hex(v.scalar), hex(v.u)).toString('hex') === v.out;
  });
});
check('X25519 RFC 7748 5.2, 1 and 1000 iterations', function () {
  var k = new Buffer(32);
  k.fill(0);
  k[0] = 9;
  var u = k;
  var i;
  var next;
  var one = null;
  for (i = 0; i < 1000; i += 1) {
    next = x.x25519(k, u);
    u = k;
    k = next;
    if (i === 0) { one = k.toString('hex'); }
  }
  return one === vectors.iterated.one && k.toString('hex') === vectors.iterated.thousand;
});
check('X25519 RFC 7748 6.1 key exchange', function () {
  var d = vectors.dh;
  return x.publicKey(hex(d.a)).toString('hex') === d.A && x.publicKey(hex(d.b)).toString('hex') === d.B &&
    x.x25519(hex(d.a), hex(d.B)).toString('hex') === d.K && x.x25519(hex(d.b), hex(d.A)).toString('hex') === d.K;
});

var ed = load('ed25519.js');
vectors.ed25519.forEach(function (v) {
  var seed = hex(v.seed);
  var message = hex(v.message);
  var pk = hex(v['public']);
  check('Ed25519 RFC 8032 TEST ' + v.name + ': public key, signature, verify', function () {
    return ed.publicKey(seed).toString('hex') === v['public'] && ed.sign(seed, message).toString('hex') === v.signature &&
      ed.verify(pk, message, hex(v.signature)) === true;
  });
  check('Ed25519 TEST ' + v.name + ' refuses a changed signature, message or key', function () {
    var s = hex(v.signature);
    return ed.verify(pk, message, flip(s, 0)) === false && ed.verify(pk, message, flip(s, 40)) === false &&
      ed.verify(pk, Buffer.concat([message, new Buffer([0])]), s) === false && ed.verify(flip(pk, 1), message, s) === false;
  });
});

var hkdf = load('hkdf.js');
vectors.hkdf.forEach(function (v, i) {
  check('HKDF-SHA512 case ' + (i + 1) + ', ' + vectors.sources.hkdf, function () {
    return hkdf.hkdf(hex(v.ikm), hex(v.salt), hex(v.info), v.length).toString('hex') === v.out;
  });
});

var srp = load('srp.js');
vectors.srp.forEach(function (v) {
  function server() {
    var s = new srp.Server(v.pin, { salt: hex(v.salt), b: hex(v.b) });
    s.makeVerifier();
    s.makePublic();
    s.takeClientPublic(hex(v.A));
    return s;
  }
  check('SRP code ' + v.pin + ': B, client proof, server proof and key equal srptools', function () {
    var s = server();
    var proof = s.checkProof(hex(v.M1));
    return s.B.toString('hex') === v.B && proof !== null && proof.toString('hex') === v.M2 && s.K.toString('hex') === v.K;
  });
  check('SRP code ' + v.pin + ' refuses a changed proof', function () {
    return server().checkProof(flip(hex(v.M1), 5)) === null;
  });
});
check('SRP refuses a public value of zero or N', function () {
  var s = new srp.Server('1111');
  s.makeVerifier();
  s.makePublic();
  var zero = new Buffer(384);
  zero.fill(0);
  var prime = require('crypto').getDiffieHellman('modp15').getPrime();
  return prime.length === 384 && throws(function () { s.takeClientPublic(zero); }) &&
    throws(function () { s.takeClientPublic(prime); }) && throws(function () { s.takeClientPublic(new Buffer(0)); });
});

/* Refusals the standards require (RFC 8032 5.1.3 and 5.1.7, RFC 5869 2.3). With the identity point
   as R and s = 0, a key that is accepted without these checks verifies any message. */
var identity = '0100000000000000000000000000000000000000000000000000000000000000';
var forged = hex(identity + '0000000000000000000000000000000000000000000000000000000000000000');
check('Ed25519 refuses a public key with y >= p (RFC 8032 5.1.3)', function () {
  return ed.verify(hex('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'), hex('aa'), forged) === false;
});
check('Ed25519 refuses a public key with x = 0 and the sign bit (RFC 8032 5.1.3)', function () {
  return ed.verify(hex(identity.slice(0, 62) + '80'), hex('aa'), forged) === false;
});
check('Ed25519 refuses a signature whose s is raised by the group order (RFC 8032 5.1.7)', function () {
  var v = vectors.ed25519[0];
  var order = hex('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010');
  var s = hex(v.signature);
  var carry = 0;
  var j;
  var t;
  for (j = 0; j < 32; j += 1) { t = s[32 + j] + order[j] + carry; s[32 + j] = t & 255; carry = t >> 8; }
  return ed.verify(hex(v['public']), hex(v.message), s) === false;
});
check('HKDF-SHA512 gives 255 x 64 bytes and refuses one more (RFC 5869 2.3)', function () {
  return hkdf.hkdf(hex('aa'), hex('bb'), hex('cc'), 255 * 64).length === 255 * 64 &&
    throws(function () { hkdf.hkdf(hex('aa'), hex('bb'), hex('cc'), 255 * 64 + 1); });
});

console.log(count - failures + ' of ' + count + ' cipher checks passed');
process.exit(failures ? 1 : 0);
