/* What a restart must not lose, in one file whose path the caller gives: the TV's identity for the
   remote (id and long-term key), each paired phone's id and public key, and, when there are any, the
   token of the TV's own permission (tvToken), a mark that a start has used it and the TV has not
   accepted it yet (tvTokenTried), that the TV said no when it was last asked (tvRefused), and the trackpad's speed. Nothing else is ever
   written. A file that is not exactly that is not used. Node 4.4.3. */
var fs = require('fs');
var path = require('path');

var MAX_PHONES = 8;
var MAX_BYTES = 262144;
var MODE = parseInt('600', 8);

function isKey(v) { return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v); }

function isPhone(p) { return !!p && typeof p.id === 'string' && isKey(p.publicKey); }

/* A speed or a token that is not one is left out; the rest of the file still counts. */
function isSpeed(v) { return v === 0.75 || v === 1 || v === 1.35; }
function isToken(v) { return typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v); }

/* { kept: { id, seed, phones: [{ id, publicKey }], tvToken, tvTokenTried, tvRefused, speed } }, or { reason } when there is none to use.
   A reason never holds anything read from the file. */
function read(file) {
  var found;
  var text;
  try {
    found = fs.statSync(file);
    /* Reading a pipe would wait for ever. */
    if (!found.isFile()) { return { reason: 'not a regular file' }; }
    if (found.size > MAX_BYTES) { return { reason: 'the file is broken' }; }
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { reason: e.code === 'ENOENT' ? 'no file yet' : 'cannot read: ' + e.code };
  }
  var data;
  try { data = JSON.parse(text); } catch (e) { return { reason: 'the file is broken' }; }
  if (!data || data.version !== 1 || typeof data.id !== 'string' || !data.id || !isKey(data.seed) ||
      !Array.isArray(data.phones) || !data.phones.every(isPhone)) {
    return { reason: 'the file is broken' };
  }
  return { kept: {
    id: data.id,
    seed: new Buffer(data.seed, 'hex'),
    tvToken: isToken(data.tvToken) ? data.tvToken : '',
    tvTokenTried: data.tvTokenTried === true,
    tvRefused: data.tvRefused === true,
    speed: isSpeed(data.speed) ? data.speed : 1,
    phones: data.phones.slice(-MAX_PHONES).map(function (p) {
      return { id: p.id, publicKey: new Buffer(p.publicKey, 'hex') };
    })
  } };
}

/* Through a second file and a rename, so that the file is whole or as before. more: { tvToken,
   tvTokenTried, tvRefused, speed }, not written when empty, false or 1. Throws. */
function write(file, identity, phones, more) {
  var data = { version: 1, id: identity.id, seed: identity.seed.toString('hex'),
    phones: phones.map(function (p) { return { id: p.id, publicKey: p.publicKey.toString('hex') }; }) };
  if (more && isToken(more.tvToken)) {
    data.tvToken = more.tvToken;
    if (more.tvTokenTried) { data.tvTokenTried = true; }
  }
  if (more && more.tvRefused) { data.tvRefused = true; }
  if (more && isSpeed(more.speed) && more.speed !== 1) { data.speed = more.speed; }
  var body = new Buffer(JSON.stringify(data), 'utf8');
  var next = file + '.tmp';
  var fd;
  var done = 0;
  try { fs.unlinkSync(next); } catch (e) { if (e.code !== 'ENOENT') { throw e; } }
  try {
    fd = fs.openSync(next, 'wx', MODE);
    try {
      /* The mode given to open is cut by the process mask. */
      fs.fchmodSync(fd, MODE);
      while (done < body.length) { done += fs.writeSync(fd, body, done, body.length - done, null); }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(next, file);
  } catch (e) {
    try { fs.unlinkSync(next); } catch (e2) { if (e2.code !== 'ENOENT') { e.message += ' (second file left)'; } }
    throw e;
  }
}

/* The "data" folder of the app's package: the first one found in a folder above the given one, at
   most 5 up, never one at the top of the disk. null when there is none. */
function dataFolder(from) {
  var at = path.resolve(from);
  var i;
  var parent;
  for (i = 0; i < 5; i += 1) {
    parent = path.dirname(at);
    if (parent === at || path.dirname(parent) === parent) { break; }
    try {
      if (fs.statSync(path.join(parent, 'data')).isDirectory()) { return path.join(parent, 'data'); }
    } catch (e) {
      /* None here, or not to be looked at: go on up. */
    }
    at = parent;
  }
  return null;
}

/* Writes a file there, reads it back and removes it. '' when that worked, else why not. */
function probe(folder) {
  var name = path.join(folder, 'remote-test.' + process.pid);
  var said = '';
  try {
    fs.writeFileSync(name, 'remote', { mode: MODE });
    if (fs.readFileSync(name, 'utf8') !== 'remote') { said = 'read back differs'; }
  } catch (e) {
    said = e.code || 'error';
  }
  try {
    fs.unlinkSync(name);
  } catch (e) {
    if (e.code !== 'ENOENT') { said = said || 'cannot remove: ' + (e.code || 'error'); }
  }
  return said;
}

/* The first folder of the list that can be written: { folder, failed: [{ folder, reason }] }, folder
   null when none can. A null in the list is a folder that was looked for and not found. */
function choose(folders) {
  var failed = [];
  var i;
  var reason;
  for (i = 0; i < folders.length; i += 1) {
    reason = folders[i] ? probe(folders[i]) : 'not found';
    if (!reason) { return { folder: folders[i], failed: failed }; }
    failed.push({ folder: folders[i] || 'a data folder above the service', reason: reason });
  }
  return { folder: null, failed: failed };
}

module.exports.dataFolder = dataFolder;
module.exports.choose = choose;
module.exports.MAX_PHONES = MAX_PHONES;
module.exports.read = read;
module.exports.write = write;
