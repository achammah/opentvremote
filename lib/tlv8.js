/* TLV8, the format inside the pairing messages (pyatv auth/hap_tlv8.py read_tlv, write_tlv). */

var MAX_LIST = 4096;

function read(buf) {
  /* Only bytes: an array or a text from the wire has "lengths" that can be negative, and the loop
     then never ends. */
  if (!Buffer.isBuffer(buf)) { throw new Error('TLV data is not bytes'); }
  /* A pairing list is a few hundred bytes (the longest value is the 384-byte public key). A longer
     one is not read: a value is copied at each repeat of its tag, 21800 times in 64 KB. */
  if (buf.length > MAX_LIST) { throw new Error('TLV list too long'); }
  var out = {};
  var pos = 0;
  var tag;
  var len;
  var value;
  while (pos < buf.length) {
    if (pos + 2 > buf.length) { throw new Error('TLV header cut short'); }
    tag = buf[pos];
    len = buf[pos + 1];
    if (pos + 2 + len > buf.length) { throw new Error('TLV value cut short'); }
    value = buf.slice(pos + 2, pos + 2 + len);
    out[tag] = out.hasOwnProperty(tag) ? Buffer.concat([out[tag], value]) : value;
    pos += 2 + len;
  }
  return out;
}

/* pairs: a list of [tag, Buffer] in the order to write. A value over 255 bytes is split. */
function write(pairs) {
  var parts = [];
  pairs.forEach(function (pair) {
    var value = pair[1];
    var pos = 0;
    var size;
    do {
      size = Math.min(255, value.length - pos);
      parts.push(new Buffer([pair[0], size]), value.slice(pos, pos + size));
      pos += size;
    } while (pos < value.length);
  });
  return Buffer.concat(parts);
}

module.exports.read = read;
module.exports.write = write;
