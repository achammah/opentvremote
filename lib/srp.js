/* SRP-6a server, 3072-bit group and SHA-512, following srptools (the library pyatv and
   atvr4samsung use): context.py (k, x, v, u, B, S, K, M, H(A|M|K)). Numbers are hashed without
   leading zero bytes except where PAD is stated there. */
var crypto = require('crypto');
var bigint = require('./bigint.js');

var PRIME = new Buffer('ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf0598da48361c55d39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb9ed529077096966d670c354e4abc9804f1746c08ca18217c32905e462e36ce3be39e772c180e86039b2783a2ec07a28fb5c55df06f4c52c9de2bcbf6955817183995497cea956ae515d2261898fa051015728e5a8aaac42dad33170d04507a33a85521abdf1cba64ecfb850458dbef0a8aea71575d060c7db3970f85a6e1e4c7abf5ae8cdb0933d71e8c94e04a25619dcee3d2261ad2ee6bf12ffa06d98a0864d87602733ec86a64521f2b18177b200cbbe117577a615d6c770988c0bad946e208e24fa074e5ab3143db5bfce0fd108e4b82d120a93ad2caffffffffffffffff', 'hex');
var GENERATOR = new Buffer([5]);
var USER = 'Pair-Setup';

var group = null;

function getGroup() {
  if (!group) { group = bigint.context(PRIME); }
  return group;
}

function hash() {
  var h = crypto.createHash('sha512');
  var i;
  for (i = 0; i < arguments.length; i += 1) { h.update(arguments[i]); }
  return new Buffer(h.digest('hex'), 'hex');
}

function strip(buf) {
  var i = 0;
  while (i < buf.length - 1 && buf[i] === 0) { i += 1; }
  return buf.slice(i);
}

function pad(buf) {
  var out = new Buffer(PRIME.length);
  out.fill(0);
  buf.copy(out, PRIME.length - buf.length);
  return out;
}

/* Constant-time comparison: Node 4.4.3 has no crypto.timingSafeEqual. */
function same(a, b) {
  var diff = a.length ^ b.length;
  var i;
  for (i = 0; i < a.length && i < b.length; i += 1) { diff |= a[i] ^ b[i]; }
  return diff === 0;
}

function randomNonZeroFirst(n) {
  var out = crypto.randomBytes(n);
  while (out[0] === 0) { out = crypto.randomBytes(n); }
  return out;
}

/* A server session is built in two steps and checked in two steps, so that the caller can give the
   event loop a turn between the long powers. options.salt and options.b fix values for tests. */
function Server(pin, options) {
  var o = options || {};
  this.pin = String(pin);
  this.salt = o.salt || randomNonZeroFirst(16);
  this.b = o.b || randomNonZeroFirst(32);
  this.B = null;
  this.K = null;
}

Server.prototype.makeVerifier = function () {
  var x = hash(this.salt, hash(USER + ':' + this.pin));
  this.v = getGroup().modPow(GENERATOR, strip(x));
};

Server.prototype.makePublic = function () {
  var g = getGroup();
  var k = hash(PRIME, pad(GENERATOR));
  var gb = g.modPow(GENERATOR, this.b);
  this.B = strip(g.addMod(g.mulMod(k, this.v), gb));
};

/* First half of M3: A * v^u mod N. Throws when A is a multiple of N. */
Server.prototype.takeClientPublic = function (A) {
  var g = getGroup();
  var zero = new Buffer(PRIME.length);
  zero.fill(0);
  if (!A || A.length === 0 || A.length > PRIME.length || same(pad(A), zero) || same(pad(A), PRIME)) {
    throw new Error('client public value refused');
  }
  this.A = strip(A);
  var u = hash(pad(this.A), pad(this.B));
  this.base = g.mulMod(this.A, g.modPow(this.v, strip(u)));
};

/* Second half: the session key, then the client's proof. Returns the server proof, or null. */
Server.prototype.checkProof = function (clientProof) {
  var g = getGroup();
  var S = strip(g.modPow(this.base, this.b));
  var K = hash(S);
  var hn = hash(PRIME);
  var hg = hash(GENERATOR);
  var mix = new Buffer(hn.length);
  var i;
  for (i = 0; i < hn.length; i += 1) { mix[i] = hn[i] ^ hg[i]; }
  var expected = hash(strip(mix), strip(hash(USER)), this.salt, this.A, this.B, K);
  if (!same(expected, clientProof)) { return null; }
  this.K = K;
  return hash(this.A, expected, K);
};

module.exports.Server = Server;
