/* HKDF (RFC 5869) with SHA-512: Node 4.4.3 has HMAC but no HKDF. */
var crypto = require('crypto');

function hmac(key, data) {
  return new Buffer(crypto.createHmac('sha512', key).update(data).digest('hex'), 'hex');
}

function hkdf(ikm, salt, info, length) {
  /* RFC 5869 section 2.3: at most 255 blocks of the hash's 64 bytes. */
  if (!(length >= 0 && length <= 255 * 64)) { throw new Error('HKDF length out of range'); }
  var prk = hmac(new Buffer(salt), ikm);
  var out = new Buffer(0);
  var t = new Buffer(0);
  var i;
  for (i = 1; out.length < length; i += 1) {
    t = hmac(prk, Buffer.concat([t, new Buffer(info), new Buffer([i])]));
    out = Buffer.concat([out, t]);
  }
  return out.slice(0, length);
}

module.exports.hkdf = hkdf;
