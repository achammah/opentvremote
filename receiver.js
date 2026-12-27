/* The receiver: announces a TV to the iPhone's Apple TV remote, answers Companion Link pairing and the phone's
   keyboard, lets the phone's remote drive a page or the TV (lib/remote.js; a page talks to it on
   127.0.0.1:8823), and serves /status on port 8822. No screen. run.js starts it on a computer, service.js
   inside a Samsung TV. The TV itself is a driver (drivers/README.md), given with setDriver.
   The pairing is kept in memory only, unless the caller gives a file: REMOTE_STATE, or setStateFile(path)
   before onStart (which wins), or folders to try in order (setStateFolders). It holds the TV's id and key,
   the paired phones' ids and public keys, the token of the TV's permission for its keys or that the owner
   refused it, and the trackpad's speed (lib/state.js).
   REMOTE_IFACE puts every socket and the announce on that one address.
   REMOTE_PORT, REMOTE_HTTP_PORT, REMOTE_APP_PORT and REMOTE_TV_PORT give other ports.
   The page's token is REMOTE_APP_TOKEN or the file lib/app-token.txt; without one there is no page.
   The status is read with a token, the query field "token", taken from REMOTE_TOKEN or from the file
   lib/status-token.txt. Without one, only this device reads it.
   For the TV's side there are two functions: onText(text) is the only way typed text leaves the
   program: setHandlers({ onText, onSubmit, onField }) registers who receives it; onCode(code) gets the pairing code to show, or null. setFieldOpen
   (true|false, currentText) is called when the TV's field opens or closes, setText(text) when the
   TV changes the text of the open field. */
var fs = require('fs');
var os = require('os');
var path = require('path');
var net = require('net');
var http = require('http');
var crypto = require('crypto');
var state = require('./lib/state.js');

var NAME = 'My TV';
var HTTP_PORT = 8822;
var COMPANION_PORT = 49153;
var APP_PORT = 8823;
var TOKEN_FILE = path.join(__dirname, 'lib', 'status-token.txt');
var APP_TOKEN_FILE = path.join(__dirname, 'lib', 'app-token.txt');
/* The name the TV shows when it asks to permit the keys. */
var TV_KEYS_NAME = 'iPhone remote';

var started = false;
/* The name announced and given at pairing. */
var announced = NAME;
var handles = {};
var status = freshStatus();
var peers = {};
/* The paired phones' ids, the oldest first. */
var order = [];
var stateFile = '';
/* Folders tried in order when no file is given; null: nothing is written. */
var stateFolders = null;
/* The file of this run; empty: keys in memory only, nothing written. */
var keepAt = '';
var identity = null;
/* Kept beside the pairing; the token is never logged or shown. */
var more = { tvToken: '', tvTokenTried: false, tvRefused: false, speed: 1 };
var handlers = {};
/* The TV: a module of drivers/ and what it is told. fieldOpen: the driver says that the TV itself has a field open. */
var driver = null;
var driverOptions = {};
var driven = null;
var fieldOpen = false;
var computer = false;
var textInput = require('./lib/textinput.js').create({
  onText: function (value) { onText(value); },
  onSubmit: function (value) { onSubmit(value); },
  changed: function (isOpen, value) {
    status.field.open = isOpen;
    status.text = value;
  }
});
var token = '';

function freshStatus() {
  return {
    name: announced,
    version: process.version,
    startTime: new Date().toISOString(),
    code: null,
    text: '',
    submitted: null,
    field: { open: false, phonesListening: 0 },
    steps: {},
    counters: { connections: 0, openConnections: 0, setupStarted: 0, wrongCode: 0, paired: 0,
      verifyStarted: 0, verified: 0, unknownPhone: 0, badSignature: 0, textChanges: 0, submits: 0, keysIgnored: 0,
      keepAlives: 0, otherFrames: 0, overPace: 0 },
    timingsMs: {},
    messages: {},
    pairedPhones: 0,
    keeping: 'memory only: no file given',
    lastError: null,
    errors: [],
    companion: {},
    http: {},
    mdns: {},
    trace: []
  };
}

/* The app's side: onText(text) with the whole text at each change made on a phone, onSubmit(text)
   when Return is pressed there (the text stays), onField(open, text) when setFieldOpen is called.
   A handler that throws is recorded and nothing else stops. */
function setHandlers(given) {
  handlers = given || {};
}

function tell(name, first, second) {
  if (typeof handlers[name] !== 'function') { return; }
  try {
    handlers[name](first, second);
  } catch (e) {
    fail(name, e);
  }
}

function onText(value) {
  status.text = value;
  status.counters.textChanges += 1;
  tell('onText', value);
  if (handles.remote) { handles.remote.text(value); }
  toDriver('text', value);
}

function onSubmit(value) {
  status.submitted = value;
  status.counters.submits += 1;
  tell('onSubmit', value);
  if (handles.remote) { handles.remote.submit(value); }
  toDriver('submit', value);
}

/* Typed text goes to the TV only while its own field is open. */
function toDriver(name, value) {
  if (!fieldOpen || !driven || typeof driven[name] !== 'function') { return; }
  try { driven[name](value); } catch (e) { fail('driver', e); }
}

function setText(value) {
  try {
    textInput.setText(value);
  } catch (e) {
    fail('text', e);
  }
}

function setFieldOpen(isOpen, currentText) {
  try {
    textInput.setFieldOpen(isOpen, currentText);
    tell('onField', textInput.state().open, textInput.state().text);
  } catch (e) {
    fail('field', e);
  }
}

function text(e) {
  return String((e && (e.code ? e.code + ': ' : '') + (e.message || e)) || e);
}

function fail(where, e) {
  status.lastError = where + ': ' + text(e);
  status.errors.push(new Date().toISOString() + ' ' + status.lastError);
  if (status.errors.length > 10) { status.errors.shift(); }
}

function step(name, state) { status.steps[name] = state; }

function timed(name, fn) {
  var t0 = process.hrtime();
  var value = fn();
  var d = process.hrtime(t0);
  var ms = Math.round((d[0] * 1000 + d[1] / 1e6) * 10) / 10;
  var t = status.timingsMs[name] || { last: 0, max: 0, runs: 0 };
  t.last = ms;
  t.max = Math.max(t.max, ms);
  t.runs += 1;
  status.timingsMs[name] = t;
  return value;
}

function uuid() {
  var h = crypto.randomBytes(16).toString('hex').toUpperCase();
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16) + '-A' + h.slice(17, 20) + '-' + h.slice(20);
}

/* The id and the long-term key are those of the kept file, when there is one. */
function newIdentity(kept) {
  var ed25519 = require('./lib/ed25519.js');
  var seed = kept ? kept.seed : crypto.randomBytes(32);
  return {
    id: kept ? kept.id : uuid(),
    seed: seed,
    publicKey: timed('ed25519PublicKey', function () { return ed25519.publicKey(seed); }),
    altIRK: crypto.randomBytes(16),
    accountID: uuid(),
    wifiMAC: crypto.randomBytes(6),
    mac: crypto.randomBytes(6)
  };
}

function peer(id) {
  return Object.prototype.hasOwnProperty.call(peers, 'id:' + id) ? peers['id:' + id] : null;
}

function remember(id, ltpk) {
  var at = order.indexOf(id);
  if (at >= 0) { order.splice(at, 1); }
  order.push(id);
  peers['id:' + id] = ltpk;
  if (keepAt && order.length > state.MAX_PHONES) { delete peers['id:' + order.shift()]; }
  status.pairedPhones = order.length;
}

function savePeer(id, ltpk) {
  remember(id, ltpk);
  keep();
}

/* Writes the file after a pairing. A failure is told in the status and nothing else stops. */
function keep() {
  if (!keepAt) { return; }
  try {
    state.write(keepAt, identity, order.map(function (id) { return { id: id, publicKey: peers['id:' + id] }; }), more);
    status.keeping = 'kept';
  } catch (e) {
    status.keeping = 'memory only: cannot write: ' + (e.code || 'error');
  }
}

/* What the file of an earlier run holds, or null. */
function readKept() {
  if (!keepAt) { return null; }
  var found = state.read(keepAt);
  status.keeping = found.kept ? 'kept' : 'memory only: ' + found.reason;
  return found.kept || null;
}

function setStateFile(file) { stateFile = String(file || ''); }
function setStateFolders(folders) { stateFolders = folders; }
/* Before onStart. options go to the driver's create(), besides those of drivers/README.md. */
function setDriver(module, options) {
  driver = module;
  driverOptions = options || {};
}
/* The owner of this computer starts it on purpose (run.js): it may announce on the network. */
function onComputer() { computer = true; }

/* One label of a network name: no dot, 1 to 63 bytes. */
function setName(given) {
  var next = String(given || '');
  if (!next || next.indexOf('.') >= 0 || Buffer.byteLength(next, 'utf8') > 63) {
    fail('name', new Error('a name is 1 to 63 bytes without a dot'));
    return;
  }
  if (next === announced) { return; }
  announced = next;
  status.name = next;
  if (!started) { return; }
  /* While running: goodbye for the old name, then the new one is announced. */
  if (handles.host) { handles.host.name = next; }
  if (handles.mdns) {
    handles.mdns.stop();
    handles.mdns = null;
    handles.announce();
  }
}

/* The file in the first folder that can be written, '' when there is none. */
function fileInFolders(folders) {
  var found = state.choose(folders);
  status.folder = found.folder;
  status.folderTries = found.failed;
  if (found.folder) { return path.join(found.folder, 'remote-state.json'); }
  status.keeping = 'memory only: no folder can be written: ' +
    found.failed.map(function (f) { return f.folder + ' (' + f.reason + ')'; }).join(', ');
  return '';
}

function addresses() {
  if (process.env.REMOTE_IFACE) { return [process.env.REMOTE_IFACE]; }
  var all = os.networkInterfaces();
  var out = [];
  Object.keys(all).forEach(function (name) {
    all[name].forEach(function (a) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) { out.push(a.address); }
    });
  });
  return out;
}

function port(name, normal) { return /^\d+$/.test(process.env[name] || '') ? Number(process.env[name]) : normal; }

function readToken(name, file) {
  if (process.env[name]) { return process.env[name]; }
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    if (e.code !== 'ENOENT') { fail('token file', e); }
    return '';
  }
}

/* Compares digests of equal length, every byte, so that the time tells nothing about the token. */
function tokenGiven(url) {
  var found = /[?&]token=([^&]*)/.exec(url);
  var a = crypto.createHash('sha256').update(found ? found[1] : '', 'utf8').digest('hex');
  var b = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  var diff = 0;
  var i;
  for (i = 0; i < a.length; i += 1) { diff |= a.charCodeAt(i) ^ b.charCodeAt(i); }
  return !!token && !!found && diff === 0;
}

/* Who gets what. No token configured: this device gets the status without code and text, any
   other address only {"ok":true}. Token configured: only a request that carries it gets the
   status, and code and text only when it also comes from this device. */
function view(req) {
  var from = String(req.connection.remoteAddress || '').replace('::ffff:', '');
  var loopback = from.indexOf('127.') === 0 || from === '::1';
  var given = tokenGiven(req.url);
  if (token ? !given : !loopback) { return { ok: true }; }
  var local = loopback && given;
  var out = {};
  Object.keys(status).forEach(function (k) { out[k] = status[k]; });
  out.field = { open: status.field.open, phonesListening: textInput.listening() };
  if (!local) {
    delete out.code;
    delete out.text;
    delete out.submitted;
  }
  if (!given) { delete out.trace; delete out.keeping; delete out.folder; delete out.folderTries; }
  return out;
}

function startHttp(iface) {
  var server = http.createServer(function (req, res) {
    try {
      if (req.method === 'GET' && req.url.split('?')[0] === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(view(req)));
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
      }
    } catch (e) {
      fail('status', e);
      try { res.end(); } catch (e2) { fail('status end', e2); }
    }
  });
  server.on('error', function (e) { status.http.error = text(e); fail('http', e); });
  server.listen(port('REMOTE_HTTP_PORT', HTTP_PORT), iface || '0.0.0.0', function () { status.http.listening = server.address(); });
  handles.http = server;
}

/* A connection over its address's pace is closed as the system hands it over, before Node makes a
   socket for it or reads a byte: a socket made and destroyed still costs memory until collected.
   The hook is the one Node 4.4.3's net module sets on its listening handle. */
function paceAtAccept(server, handler) {
  var handle = server._handle;
  var real = handle && handle.onconnection;
  status.companion.paced = typeof real === 'function';
  if (!status.companion.paced) {
    fail('pace', new Error('no accept hook in this Node, new connections are not paced'));
    return;
  }
  /* An error in here must not leave the accepted connection open with nobody to close it. */
  var said = false;
  function report(e) {
    if (!said) { said = true; fail('pace', e); }
  }
  handle.onconnection = function (err, client) {
    try {
      var peer = {};
      if (!err && client) {
        client.getpeername(peer);
        if (!handler.admit(String(peer.address || ''))) { client.close(); return; }
      }
      real.apply(this, arguments);
    } catch (e) {
      report(e);
      try { if (client) { client.close(); } } catch (e2) { report(e2); }
    }
  };
}

/* The kept token, once for each start. A TV that forgot it may ask the owner at every try, and this program
   may be started often: a mark in the file says that a start used it, until the TV accepts it. A start
   that finds the mark, or cannot write it, uses no token: nothing is asked before the owner holds TV. */
function tokenForStart() {
  if (!more.tvToken) { return ''; }
  if (more.tvTokenTried) { status.remote.permission = 'kept, not used: the last start with it was not accepted'; return ''; }
  more.tvTokenTried = true;
  keep();
  if (status.keeping !== 'kept') { status.remote.permission = 'kept, not used: the file cannot be written'; return ''; }
  status.remote.permission = 'kept, used';
  return more.tvToken;
}

function permitted() {
  status.remote.permission = 'given';
  if (more.tvTokenTried) { more.tvTokenTried = false; keep(); }
}

/* The driver gets what remote.js gives and what the caller gave; the caller's wins. */
function startDriver(given) {
  var all = {};
  [given, driverOptions].forEach(function (from) { Object.keys(from).forEach(function (k) { if (from[k] !== undefined) { all[k] = from[k]; } }); });
  all.field = function (isOpen, value) {
    fieldOpen = isOpen === true;
    setFieldOpen(fieldOpen, value);
  };
  driven = driver.create(all);
  return driven;
}

/* Whatever fails in here, pairing and typing go on. */
function startRemote() {
  status.remote = {};
  handles.remote = require('./lib/remote.js').create({
    link: { token: readToken('REMOTE_APP_TOKEN', APP_TOKEN_FILE), port: port('REMOTE_APP_PORT', APP_PORT) },
    tv: { hosts: ['127.0.0.1'].concat(addresses()), port: port('REMOTE_TV_PORT', undefined), name: TV_KEYS_NAME },
    driver: driver && { create: startDriver },
    loadToken: tokenForStart,
    /* An empty one: the TV refused it. */
    saveToken: function (value) { more.tvToken = value; more.tvTokenTried = false; keep(); },
    permitted: permitted,
    refused: more.tvRefused,
    saveRefused: function (is) { more.tvRefused = is; keep(); },
    speed: more.speed,
    saveSpeed: function (value) { more.speed = value; keep(); },
    setFieldOpen: setFieldOpen,
    setText: setText,
    fail: fail,
    status: status.remote
  });
}

function startCompanion(iface, identity) {
  var companion = require('./lib/companion.js');
  var mdns = require('./lib/mdns.js');
  var host = { name: announced, identity: identity, status: status, textInput: textInput,
    peer: peer, savePeer: savePeer, step: step, fail: fail, timed: timed,
    remote: handles.remote || null, codeShown: function (code) { if (handles.remote) { handles.remote.code(code); } tell('onCode', code); } };
  var handler = companion.createHandler(host);
  handles.host = host;
  var server = net.createServer(function (socket) {
    try { handler.accept(socket); } catch (e) { fail('accept', e); }
  });
  var tried = false;
  server.on('error', function (e) {
    fail('companion port', e);
    if (!tried && e.code === 'EADDRINUSE') {
      tried = true;
      server.listen(0, iface || '0.0.0.0');
    }
  });
  server.on('listening', function () {
    paceAtAccept(server, handler);
    status.companion.listening = server.address();
    step('listen', 'ok');
    handles.announce = function () {
    try {
      handles.mdns = mdns.start({ name: announced, port: server.address().port, identifier: identity.id,
        loopback: iface, addresses: addresses, state: status.mdns });
      status.mdns.txt = mdns.txtRecords(identity.id);
    } catch (e) {
      step('announce', 'failed: ' + text(e));
      fail('announce', e);
    }
    };
    handles.announce();
  });
  server.listen(port('REMOTE_PORT', COMPANION_PORT), iface || '0.0.0.0');
  handles.companion = server;
  handles.handler = handler;
}

function run() {
  if (started) { return; }
  var iface = process.env.REMOTE_IFACE || null;
  /* Started by itself on a Mac it is a test: without a loopback address it must announce nothing. */
  if (!computer && process.platform === 'darwin' && !(iface && iface.indexOf('127.') === 0)) {
    throw new Error('refusing to start on a Mac without REMOTE_IFACE set to a loopback address');
  }
  started = true;
  status = freshStatus();
  status.field.open = textInput.state().open;
  status.text = textInput.state().text;
  peers = {};
  order = [];
  keepAt = stateFile || process.env.REMOTE_STATE || '';
  if (!keepAt && stateFolders) { keepAt = fileInFolders(stateFolders); }
  identity = null;
  handles = {};
  token = readToken('REMOTE_TOKEN', TOKEN_FILE);
  more = { tvToken: '', tvTokenTried: false, tvRefused: false, speed: 1 };
  try { startHttp(iface); step('status', 'ok'); } catch (e) { fail('http', e); }
  try {
    var kept = readKept();
    identity = newIdentity(kept);
    (kept ? kept.phones : []).forEach(function (p) { remember(p.id, p.publicKey); });
    if (kept) { more = { tvToken: kept.tvToken, tvTokenTried: kept.tvTokenTried, tvRefused: kept.tvRefused, speed: kept.speed }; }
    step('keys', kept ? 'ok, from the file' : 'ok, in memory');
  } catch (e) {
    step('keys', 'failed: ' + text(e));
    fail('keys', e);
  }
  if (identity) {
    try { startRemote(); } catch (e) { fail('remote', e); }
    try { startCompanion(iface, identity); } catch (e) { step('listen', 'failed: ' + text(e)); fail('companion', e); }
  }
  /* A failure in a late callback is recorded instead of ending the process. */
  handles.guard = function (e) { fail('uncaught', e); };
  process.on('uncaughtException', handles.guard);
  /* Ended from outside: say goodbye on the network, then end as the signal says. */
  handles.sigterm = function () {
    stop(function () { process.kill(process.pid, 'SIGTERM'); });
  };
  process.once('SIGTERM', handles.sigterm);
}

/* done(), when given, is called once the goodbye has left. */
function stop(done) {
  var after = typeof done === 'function' ? done : null;
  var said = false;
  if (handles.sigterm) { process.removeListener('SIGTERM', handles.sigterm); }
  ['mdns', 'handler', 'remote', 'companion', 'http'].forEach(function (k) {
    try {
      if (!handles[k]) { return; }
      if (k === 'mdns') { said = true; handles[k].stop(after); } else if (k === 'handler') { handles[k].closeAll(); } else if (k === 'remote') { handles[k].stop(); } else { handles[k].close(); }
    } catch (e) {
      fail('stop ' + k, e);
    }
  });
  if (handles.guard) { process.removeListener('uncaughtException', handles.guard); }
  handles = {};
  driven = null;
  fieldOpen = false;
  started = false;
  if (after && !said) { after(); }
}

module.exports.onStart = run;
module.exports.onRequest = run;
module.exports.onExit = stop;
module.exports.setHandlers = setHandlers;
module.exports.setStateFile = setStateFile;
module.exports.setStateFolders = setStateFolders;
module.exports.setName = setName;
module.exports.setDriver = setDriver;
module.exports.onComputer = onComputer;
module.exports.textInput = textInput;
module.exports.setFieldOpen = setFieldOpen;
module.exports.setText = setText;
