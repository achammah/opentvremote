/* The receiving side of Companion Link: frames, pair-setup, pair-verify and the answers to the
   iPhone's session start. Behaviour follows atvr4samsung (MIT) companion/protocol/auth.py,
   appletv.py and server.py, themselves derived from pyatv (MIT). Keyboard messages go to
   textinput.js; touches, buttons and media commands to host.remote (remote.js), when there is one. */
var crypto = require('crypto');
var tlv8 = require('./tlv8.js');
var opack = require('./opack.js');
var chacha = require('./chacha20poly1305.js');
var hkdf = require('./hkdf.js').hkdf;
var x25519 = require('./x25519.js');
var ed25519 = require('./ed25519.js');
var srp = require('./srp.js');
var keyboard = require('./textinput.js');

/* pyatv protocols/companion/connection.py FrameType */
var NOOP = 1;
var PS_START = 3;
var PS_NEXT = 4;
var PV_START = 5;
var PV_NEXT = 6;
var U_OPACK = 7;
var E_OPACK = 8;
var P_OPACK = 9;

/* pyatv auth/hap_tlv8.py TlvValue and ErrorCode */
var T_ID = 1;
var T_SALT = 2;
var T_PUBKEY = 3;
var T_PROOF = 4;
var T_ENCRYPTED = 5;
var T_SEQ = 6;
var T_ERROR = 7;
var T_BACKOFF = 8;
var T_SIGNATURE = 10;
var T_NAME = 17;
var T_FLAGS_M2 = 27;
var E_AUTH = 2;
var E_BACKOFF = 3;

var TRACE_LENGTH = 300;
/* The log of one message: at most so many values, so many deep. */
var SHAPE_VALUES = 48;
var SHAPE_DEPTH = 3;
/* What a phone is told of a TV that plays nothing: the volume keys work, no player. With a remote,
   nowplaying.js answers instead. */
var NO_MEDIA = { MediaControlStatus: { MediaControlFlags: 256 }, _iMC: { _mcF: 256 }, NowPlayingInfo: {} };
var MAX_SUBSCRIBED = 16;
var AUTH_NAMES = { 3: 'PS_Start', 4: 'PS_Next', 5: 'PV_Start', 6: 'PV_Next', 1: 'NoOp' };

var MAX_FRAME = 65536;
var MAX_CONNECTIONS = 8;
var HANDSHAKE_MS = 120000;
/* Codes evaluated (the phone's proof checked, right or wrong): 10 in 10 minutes, then 1 per 60 s. */
var FAIL_LIMIT = 10;
var FAIL_WINDOW_MS = 600000;
var BACKOFF_SECONDS = 60;
/* Counted for each remote address, so that one device cannot use up what another needs.
   Pairing starts that may run the long sums: 12 at once, then 1 per 10 s. */
var START_BURST = 12;
var START_EVERY_MS = 10000;
/* Pair-verify starts: 20 at once, then 1 a second. */
var VERIFY_BURST = 20;
var VERIFY_EVERY_MS = 1000;
/* The single pairing place. A holder that has sent no proof of the code gives it up to another
   address that asks once its address has had it for 30 s. The 30 s run over an address's holdings
   in a row: starting again, or leaving and coming back within 30 s of free place, gives no new
   30 s. A free place is given to whoever asks, so a phone that is alone is never refused. */
var PLACE_MS = 30000;
var MAX_ADDRESSES = 64;
/* New connections of one address: 32 at once, then 1 a second. A phone opens 1 or 2 for a pairing
   and a few per session. An address with a verified connection, or whose pairing is in progress,
   has 8 more, then 1 a second, so that its own retries do not shut it out. */
var CONNECT_BURST = 32;
var CONNECT_EVERY_MS = 1000;
var RESERVE_BURST = 8;
var RESERVE_EVERY_MS = 1000;

function bytes(n) { return new Buffer([n]); }

function newCode() {
  var n;
  do { n = crypto.randomBytes(2).readUInt16BE(0); } while (n >= 60000);
  return ('000' + (n % 10000)).slice(-4);
}

/* The names and kinds of what a message carries, for the log: numbers and truths by value, a text or
   bytes by its length only. */
function shapeOf(value) {
  var left = SHAPE_VALUES;
  function look(v, depth) {
    var out;
    var keys;
    var i;
    left -= 1;
    if (v === null || v === undefined) { return 'none'; }
    if (Buffer.isBuffer(v)) { return 'bytes ' + v.length; }
    if (typeof v === 'string') { return 'text ' + v.length; }
    if (typeof v === 'number' || typeof v === 'boolean') { return v; }
    keys = Object.keys(v);
    if (depth >= SHAPE_DEPTH) { return (Array.isArray(v) ? 'list ' : 'map ') + keys.length; }
    out = Array.isArray(v) ? [] : {};
    for (i = 0; i < keys.length && left > 0; i += 1) {
      out[Array.isArray(v) ? i : keys[i] in Object.prototype ? 'reserved name' : keys[i].slice(0, 40)] =
        look(v[keys[i]], depth + 1);
    }
    if (i < keys.length) {
      if (Array.isArray(v)) { out.push('and ' + (keys.length - i) + ' more'); } else { out['and more'] = keys.length - i; }
    }
    return out;
  }
  return look(value, 0);
}

function counterNonce(n) {
  var out = new Buffer(12);
  out.fill(0);
  out.writeUInt32LE(n % 4294967296, 0);
  out.writeUInt32LE(Math.floor(n / 4294967296), 4);
  return out;
}

/* host gives: name, identity, status, textInput, peer(id), savePeer(id, ltpk), step(name, state),
   fail(where, error), timed(name, fn), and may give remote (remote.js) and codeShown(code or null). */
function createHandler(host) {
  var open = [];
  /* One time per code evaluated; each one may be a failed guess. */
  var failures = [];
  var codeOwner = null;
  /* The connection whose pairing is in progress, from its start to its end or its close. */
  var pairing = null;
  /* The address of the present row of holdings, when the row began, when the place became free. */
  var rowAddress = null;
  var rowStart = 0;
  var freeAt = 0;
  /* What each remote address has used. Bounded: the one seen longest ago is forgotten. */
  var devices = {};

  function device(address) {
    var now = Date.now();
    var key = 'at ' + address;
    var d = devices[key];
    var names;
    if (!d) {
      names = Object.keys(devices);
      if (names.length >= MAX_ADDRESSES) {
        names.sort(function (a, b) { return devices[a].seen - devices[b].seen; });
        delete devices[names[0]];
      }
      d = devices[key] = { start: { left: START_BURST, at: now }, verify: { left: VERIFY_BURST, at: now },
        connect: { left: CONNECT_BURST, at: now }, reserve: { left: RESERVE_BURST, at: now },
        seen: now };
    }
    d.seen = now;
    return d;
  }

  var connections = 0;

  function counters() { return host.status.counters; }

  /* The log: the last messages and the opening and closing of connections, by name, direction, size,
     time and connection; of what they carry only names, kinds and numbers. */
  function note(dir, name, size, extra) {
    var entry = { time: new Date().toISOString(), dir: dir, name: String(name).slice(0, 48), bytes: size };
    Object.keys(extra || {}).forEach(function (k) { entry[k] = extra[k]; });
    host.status.trace.push(entry);
    if (host.status.trace.length > TRACE_LENGTH) { host.status.trace.shift(); }
    return entry;
  }

  function showCode(conn, code) {
    codeOwner = conn;
    host.status.code = code;
    if (host.codeShown) { host.codeShown(code); }
  }

  function hideCode(conn) {
    if (codeOwner === conn) {
      codeOwner = null;
      host.status.code = null;
      if (host.codeShown) { host.codeShown(null); }
    }
  }

  /* The pairing of this connection is over, however it ended. */
  function release(conn) {
    if (pairing === conn) {
      pairing = null;
      freeAt = Date.now();
    }
    hideCode(conn);
  }

  /* The milliseconds before this address may take the pairing place; 0: now. */
  function placeWait(address) {
    var now = Date.now();
    if (pairing) {
      /* The proof is being checked, or was right: it ends by itself, in seconds. */
      if (pairing.proofSent) { return 1000; }
      /* The same address starting again takes the place of its older connection. */
      return pairing.address === address ? 0 : Math.max(0, rowStart + PLACE_MS - now);
    }
    return 0;
  }

  /* The milliseconds until this address has a pairing start again; 0: it has one. */
  function paceWait(d) {
    var left = Math.min(START_BURST, d.start.left + (Date.now() - d.start.at) / START_EVERY_MS);
    return left < 1 ? (1 - left) * START_EVERY_MS : 0;
  }

  function take(bucket, burst, every) {
    var now = Date.now();
    bucket.left = Math.min(burst, bucket.left + (now - bucket.at) / every);
    bucket.at = now;
    if (bucket.left < 1) { return false; }
    bucket.left -= 1;
    return true;
  }

  /* The milliseconds until a code may be evaluated again; 0: now. */
  function codeWait() {
    var now = Date.now();
    failures = failures.filter(function (t) { return now - t < FAIL_WINDOW_MS; });
    if (failures.length < FAIL_LIMIT) { return 0; }
    return Math.max(0, Math.min(failures[failures.length - 1] + BACKOFF_SECONDS * 1000,
      failures[failures.length - FAIL_LIMIT] + FAIL_WINDOW_MS) - now);
  }

  function Connection(socket) {
    this.socket = socket;
    this.address = String(socket.remoteAddress || '');
    this.verifying = false;
    this.proofSent = false;
    this.buffer = new Buffer(0);
    this.queue = [];
    this.busy = false;
    this.closed = false;
    this.phase = 'idle';
    this.keys = null;
    /* After pair-setup the phone goes on, encrypted, on the same connection: the keys it would use,
       until its first encrypted frame shows that it has them. */
    this.setupKeys = null;
    this.inCount = 0;
    this.outCount = 0;
    this.textSession = false;
  }

  Connection.prototype.close = function (why) {
    if (why && !this.why) { this.why = why; }
    if (this.closed) { return; }
    this.closed = true;
    var by = this.endedBy || 'the TV';
    note(by === 'the phone' ? 'in' : 'out', 'connection closed', 0, { conn: this.number, by: by,
      why: this.why || 'closed by the program', verified: !!this.keys });
    this.queue = [];
    clearTimeout(this.deadline);
    release(this);
    host.textInput.remove(this);
    if (this.phone) { this.phone.close(); }
    var at = open.indexOf(this);
    if (at >= 0) { open.splice(at, 1); }
    counters().openConnections = open.length;
    try { this.socket.destroy(); } catch (e) { host.fail('close', e); }
  };

  /* pyatv connection.py send(): type, 3-byte length that counts the tag, header as extra data */
  Connection.prototype.send = function (type, message, label) {
    if (this.closed) { return; }
    var body = opack.pack(message);
    var length = body.length + (this.keys ? 16 : 0);
    var header = new Buffer([type, (length >> 16) & 255, (length >> 8) & 255, length & 255]);
    if (this.keys) {
      body = chacha.encrypt(this.keys.out, counterNonce(this.outCount), body, header);
      this.outCount += 1;
    }
    note('out', label || (typeof message._i === 'string' ? message._i : AUTH_NAMES[type] || 'type ' + type), 4 + body.length,
      { conn: this.number, shape: shapeOf(message) });
    this.socket.write(Buffer.concat([header, body]));
  };

  /* appletv.py send_event: message type 1 */
  Connection.prototype.event = function (name, content) {
    try {
      /* A real Apple TV numbers its events with a large number of its own. */
      this.eventNumber = (this.eventNumber || crypto.randomBytes(3).readUIntBE(0, 3) * 256) + 1;
      this.send(E_OPACK, { _i: name, _x: this.eventNumber, _t: 1, _c: content });
    } catch (e) {
      host.fail('event ' + name, e);
      this.close();
    }
  };

  Connection.prototype.holdOff = function (type, seq, where, reason, seconds) {
    var wait = seconds;
    this.refuse(type, seq, E_BACKOFF, where, reason, [[T_BACKOFF, new Buffer([wait & 255, wait >> 8])]]);
  };

  Connection.prototype.sendPairing = function (type, pairs, extra) {
    var message = { _pd: tlv8.write(pairs) };
    Object.keys(extra || {}).forEach(function (k) { message[k] = extra[k]; });
    this.send(type, message);
  };

  Connection.prototype.refuse = function (type, seq, error, where, reason, more) {
    host.step(where, 'failed: ' + reason);
    host.fail(where, new Error(reason));
    this.sendPairing(type, [[T_SEQ, bytes(seq)], [T_ERROR, bytes(error)]].concat(more || []));
    this.phase = 'failed';
    this.why = 'refused: ' + reason;
    release(this);
    this.socket.end();
  };

  Connection.prototype.data = function (chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    var length;
    while (this.buffer.length >= 4) {
      length = (this.buffer[1] << 16) | (this.buffer[2] << 8) | this.buffer[3];
      if (length > MAX_FRAME) {
        host.fail('frame', new Error('frame of ' + length + ' bytes refused'));
        this.close('a frame too long');
        return;
      }
      if (this.buffer.length < 4 + length) { break; }
      this.queue.push({ header: this.buffer.slice(0, 4), body: this.buffer.slice(4, 4 + length) });
      this.buffer = this.buffer.slice(4 + length);
    }
    if (this.queue.length > 256) {
      host.fail('frame', new Error('too many waiting frames'));
      this.close('too many waiting frames');
      return;
    }
    this.pump();
  };

  Connection.prototype.pump = function () {
    var self = this;
    if (this.busy || this.closed || !this.queue.length) { return; }
    var frame = this.queue.shift();
    this.busy = true;
    var done = function (e) {
      self.busy = false;
      if (e) {
        host.fail('frame type ' + frame.header[0], e);
        self.close('a frame it could not take');
        return;
      }
      setImmediate(function () { self.pump(); });
    };
    try {
      this.frame(frame.header, frame.body, done);
    } catch (e) {
      done(e);
    }
  };

  /* Runs the steps with a turn of the event loop between them, so that /status is answered. */
  Connection.prototype.chain = function (steps, done) {
    var self = this;
    var i = 0;
    function next() {
      if (self.closed) { done(); return; }
      try {
        steps[i]();
      } catch (e) {
        done(e);
        return;
      }
      i += 1;
      if (i < steps.length) { setTimeout(next, 20); } else { done(); }
    }
    setTimeout(next, 20);
  };

  Connection.prototype.frame = function (header, body, done) {
    var type = header[0];
    if (type === PS_START || type === PS_NEXT || type === PV_START || type === PV_NEXT) {
      /* auth.py handle_auth_frame: authentication frames are never accepted once encrypted */
      if (this.keys) { done(new Error('cleartext authentication frame after encryption')); return; }
      var logged = note('in', AUTH_NAMES[type], 4 + body.length, { conn: this.number });
      var pairingMessage = opack.unpack(body);
      logged.shape = shapeOf(pairingMessage);
      if (!pairingMessage || !Buffer.isBuffer(pairingMessage._pd)) { done(new Error('no pairing data')); return; }
      this.auth(type, tlv8.read(pairingMessage._pd), done);
      return;
    }
    /* appletv.py _handle_frame: an empty keepalive is outside the encrypted sequence */
    if (type === NOOP && body.length === 0) { note('in', 'NoOp', 4, { conn: this.number }); counters().keepAlives += 1; done(); return; }
    if (type !== U_OPACK && type !== E_OPACK && type !== P_OPACK) {
      counters().otherFrames += 1;
      note('in', 'frame type ' + type, 4 + body.length, { conn: this.number });
      done();
      return;
    }
    if (!this.keys && this.setupKeys) { this.goOnAfterPairing(header, body); }
    if (!this.keys) { done(new Error('application frame before pair-verify')); return; }
    var plain = chacha.decrypt(this.keys.input, counterNonce(this.inCount), body, header);
    this.inCount += 1;
    var message = opack.unpack(plain);
    var carried = {};
    var typed = !!message && message._i === '_tiC' && !!message._c;
    if (typed) {
      try { carried = keyboard.describe(message._c._tiD); } catch (e) { carried = { fields: ['unreadable'] }; }
    }
    carried.conn = this.number;
    carried.shape = shapeOf(message);
    var entry = note('in', message && typeof message._i === 'string' ? message._i : 'no name', 4 + body.length, carried);
    this.message(message);
    /* The length of the text after this message, so that a trace tells the two shapes apart. */
    if (typed) { entry.length = host.textInput.state().length; }
    done();
  };

  /* The first encrypted frame after M6: it counts as verified only when it opens with the keys of the
     pairing secret, which only the phone that typed the code holds. Otherwise the keys are dropped. */
  Connection.prototype.goOnAfterPairing = function (header, body) {
    var keys = this.setupKeys;
    this.setupKeys = null;
    try {
      chacha.decrypt(keys.input, counterNonce(0), body, header);
    } catch (e) {
      host.fail('after pairing', e);
      return;
    }
    this.keys = keys;
    this.phase = 'encrypted';
    clearTimeout(this.deadline);
    counters().verified += 1;
    host.step('verify3', 'ok, encrypted connection after pairing');
    note('in', 'connection goes on after pairing', 0, { conn: this.number });
  };

  Connection.prototype.auth = function (type, tlv, done) {
    var seq = tlv[T_SEQ] ? tlv[T_SEQ][0] : -1;
    var phase = this.phase;
    this.setupKeys = null;
    /* The allowed order is auth.py _next_auth_transition. */
    if (type === PS_START && seq === 1 && (phase === 'idle' || phase === 'verify3')) { this.setup1(done); return; }
    if (type === PS_NEXT && seq === 3 && phase === 'setup3') { this.setup3(tlv, done); return; }
    if (type === PS_NEXT && seq === 5 && phase === 'setup5') { this.setup5(tlv, done); return; }
    if (type === PV_START && seq === 1 && (phase === 'idle' || phase === 'paired')) { this.verify1(tlv, done); return; }
    if (type === PV_NEXT && seq === 3 && phase === 'verify3') { this.verify3(tlv, done); return; }
    done(new Error('authentication message out of order: frame ' + type + ', step ' + seq + ', after ' + phase));
  };

  /* M1 to M2: salt, server public value, flags 1; auth.py _m1_setup */
  Connection.prototype.setup1 = function (done) {
    var self = this;
    counters().setupStarted += 1;
    host.step('setup1', 'running');
    var reason = null;
    var d = device(this.address);
    var place = placeWait(this.address);
    var codes = codeWait();
    var pace = paceWait(d);
    if (place > 0) { reason = 'another pairing is in progress'; }
    else if (codes > 0) { reason = 'too many codes tried, wait'; }
    else if (pace > 0) { reason = 'too many pairing starts, wait'; }
    if (reason) {
      this.holdOff(PS_NEXT, 2, 'setup1', reason, Math.ceil(Math.max(place, codes, pace) / 1000));
      done();
      return;
    }
    take(d.start, START_BURST, START_EVERY_MS);
    var again = !!pairing && pairing.address === this.address;
    var newRow = this.address !== rowAddress || (!pairing && Date.now() - freeAt >= PLACE_MS);
    if (pairing) {
      var late = pairing;
      host.fail('setup1', new Error(again ? 'a device started its pairing again' :
        'a pairing without a proof gave up its place to another device'));
      late.close();
    }
    pairing = this;
    this.proofSent = false;
    if (newRow) {
      rowAddress = this.address;
      rowStart = Date.now();
    }
    var code = newCode();
    var session = new srp.Server(code);
    this.session = session;
    this.chain([
      function () { host.timed('srpVerifier', function () { session.makeVerifier(); }); },
      function () { host.timed('srpServerPublic', function () { session.makePublic(); }); },
      function () {
        self.phase = 'setup3';
        showCode(self, code);
        self.sendPairing(PS_NEXT, [[T_SEQ, bytes(2)], [T_SALT, session.salt], [T_PUBKEY, session.B],
          [T_FLAGS_M2, bytes(1)]], { _pwTy: 1 });
        host.step('setup1', 'ok, code on screen');
      }
    ], done);
  };

  /* M3 to M4: check the phone's proof of the code; auth.py _m3_setup */
  Connection.prototype.setup3 = function (tlv, done) {
    var self = this;
    var session = this.session;
    host.step('setup3', 'running');
    if (!tlv[T_PUBKEY] || !tlv[T_PROOF]) { done(new Error('M3 without public value or proof')); return; }
    /* The code is counted here, where it is evaluated, before the sums give the loop a turn. */
    var codes = codeWait();
    if (codes > 0) {
      this.holdOff(PS_NEXT, 4, 'setup3', 'too many codes tried, wait', Math.ceil(codes / 1000));
      done();
      return;
    }
    failures.push(Date.now());
    this.proofSent = true;
    this.chain([
      function () { host.timed('srpSharedBase', function () { session.takeClientPublic(tlv[T_PUBKEY]); }); },
      function () {
        var proof = host.timed('srpKeyAndProof', function () { return session.checkProof(tlv[T_PROOF]); });
        if (!proof) {
          counters().wrongCode += 1;
          self.refuse(PS_NEXT, 4, E_AUTH, 'setup3', 'the proof does not match: wrong code');
          return;
        }
        self.phase = 'setup5';
        self.sendPairing(PS_NEXT, [[T_PROOF, proof], [T_SEQ, bytes(4)]]);
        host.step('setup3', 'ok');
      }
    ], done);
  };

  /* M5 to M6: the two long-term keys change hands; auth.py _m5_setup and _register_setup_client */
  Connection.prototype.setup5 = function (tlv, done) {
    var self = this;
    var K = this.session.K;
    var key = hkdf(K, 'Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', 32);
    var client;
    host.step('setup5', 'running');
    this.chain([
      function () {
        client = tlv8.read(chacha.decrypt(key, new Buffer('PS-Msg05'), tlv[T_ENCRYPTED], null));
      },
      function () {
        var id = client[T_ID];
        var ltpk = client[T_PUBKEY];
        var signature = client[T_SIGNATURE];
        var ok = false;
        if (id && ltpk && ltpk.length === 32 && signature) {
          var x = hkdf(K, 'Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', 32);
          ok = host.timed('ed25519Verify', function () {
            return ed25519.verify(ltpk, Buffer.concat([x, id, ltpk]), signature);
          });
        }
        if (!ok) {
          self.refuse(PS_NEXT, 6, E_AUTH, 'setup5', 'the signature of the phone does not verify');
          return;
        }
        host.savePeer(id.toString('utf8'), ltpk);
        var me = host.identity;
        var accX = hkdf(K, 'Pair-Setup-Accessory-Sign-Salt', 'Pair-Setup-Accessory-Sign-Info', 32);
        var myId = new Buffer(me.id, 'utf8');
        var signed = host.timed('ed25519Sign', function () {
          return ed25519.sign(me.seed, Buffer.concat([accX, myId, me.publicKey]));
        });
        var other = {
          altIRK: me.altIRK,
          accountID: me.accountID,
          model: 'AppleTV6,2',
          wifiMAC: me.wifiMAC,
          name: host.name,
          mac: me.mac
        };
        var inner = tlv8.write([[T_ID, myId], [T_PUBKEY, me.publicKey], [T_SIGNATURE, signed],
          [T_NAME, opack.pack(other)]]);
        var sealed = chacha.encrypt(key, new Buffer('PS-Msg06'), inner, null);
        self.phase = 'paired';
        self.session = null;
        release(self);
        self.sendPairing(PS_NEXT, [[T_SEQ, bytes(6)], [T_ENCRYPTED, sealed]]);
        self.setupKeys = { out: hkdf(K, '', 'ServerEncrypt-main', 32), input: hkdf(K, '', 'ClientEncrypt-main', 32) };
        counters().paired += 1;
        host.step('setup5', 'ok, paired');
      }
    ], done);
  };

  /* Verify M1 to M2: fresh X25519 pair, signed; auth.py _m1_verify */
  Connection.prototype.verify1 = function (tlv, done) {
    var self = this;
    var theirs = tlv[T_PUBKEY];
    var secret = crypto.randomBytes(32);
    var mine;
    var shared;
    counters().verifyStarted += 1;
    host.step('verify1', 'running');
    if (!theirs || theirs.length !== 32) { done(new Error('verify M1 without a 32-byte public key')); return; }
    if (!take(device(this.address).verify, VERIFY_BURST, VERIFY_EVERY_MS)) {
      var next = (1 - device(this.address).verify.left) * VERIFY_EVERY_MS;
      this.holdOff(PV_NEXT, 2, 'verify1', 'too many pair-verify starts, wait', Math.max(1, Math.ceil(next / 1000)));
      done();
      return;
    }
    this.verifying = true;
    this.chain([
      function () {
        host.timed('x25519', function () {
          mine = x25519.publicKey(secret);
          shared = x25519.x25519(secret, theirs);
        });
        var any = 0;
        var i;
        for (i = 0; i < 32; i += 1) { any |= shared[i]; }
        if (any === 0) { throw new Error('public key of small order refused'); }
      },
      function () {
        var me = host.identity;
        var myId = new Buffer(me.id, 'utf8');
        var signed = host.timed('ed25519Sign', function () {
          return ed25519.sign(me.seed, Buffer.concat([mine, myId, theirs]));
        });
        var key = hkdf(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32);
        var sealed = chacha.encrypt(key, new Buffer('PV-Msg02'),
          tlv8.write([[T_ID, myId], [T_SIGNATURE, signed]]), null);
        self.pv = { key: key, shared: shared, mine: mine, theirs: theirs };
        self.phase = 'verify3';
        self.sendPairing(PV_NEXT, [[T_SEQ, bytes(2)], [T_PUBKEY, mine], [T_ENCRYPTED, sealed]]);
        host.step('verify1', 'ok');
      }
    ], done);
  };

  /* Verify M3 to M4: only a paired phone, with a good signature; auth.py _verify_client, _m3_verify */
  Connection.prototype.verify3 = function (tlv, done) {
    var self = this;
    var pv = this.pv;
    host.step('verify3', 'running');
    this.chain([
      function () {
        var inner = tlv8.read(chacha.decrypt(pv.key, new Buffer('PV-Msg03'), tlv[T_ENCRYPTED], null));
        var id = inner[T_ID];
        var ltpk = id ? host.peer(id.toString('utf8')) : null;
        if (!ltpk) {
          counters().unknownPhone += 1;
          self.refuse(PV_NEXT, 4, E_AUTH, 'verify3', 'this phone is not paired with this TV');
          return;
        }
        var ok = host.timed('ed25519Verify', function () {
          return ed25519.verify(ltpk, Buffer.concat([pv.theirs, id, pv.mine]), inner[T_SIGNATURE]);
        });
        if (!ok) {
          counters().badSignature += 1;
          self.refuse(PV_NEXT, 4, E_AUTH, 'verify3', 'the signature of the phone does not verify');
          return;
        }
        self.sendPairing(PV_NEXT, [[T_SEQ, bytes(4)]]);
        self.keys = {
          out: hkdf(pv.shared, '', 'ServerEncrypt-main', 32),
          input: hkdf(pv.shared, '', 'ClientEncrypt-main', 32)
        };
        self.pv = null;
        self.verifying = false;
        self.phase = 'encrypted';
        clearTimeout(self.deadline);
        counters().verified += 1;
        host.step('verify3', 'ok, encrypted connection');
      }
    ], done);
  };

  /* Answers to the session start: appletv.py handle__* and server.py handle__touchstart,
     handle_fetch*. Message type 1 is an event, 2 a request, 3 a response. */
  Connection.prototype.message = function (m) {
    if (!m || typeof m._i !== 'string') { return; }
    var self = this;
    var name = m._i;
    var seen = host.status.messages;
    /* A name such as constructor or __proto__ must not reach the object's prototype. */
    var key = name in Object.prototype ? 'reserved name' : name.slice(0, 48);
    seen[key] = (seen[key] || 0) + 1;
    function reply(content) { self.send(E_OPACK, { _i: name, _x: m._x, _t: 3, _c: content }); }
    if (name === '_tiStart' || name === '_tiStop' || name === '_tiC') {
      var content = null;
      try {
        content = host.textInput.message(this, m);
      } catch (e) {
        /* A keyboard message that cannot be read is recorded; the connection stays. */
        host.fail('keyboard message ' + name, e);
      }
      /* The real Apple TV's answer to _tiStart carries no name: _c, _rT, _t, _x. */
      if (content && name === '_tiStart') {
        this.send(E_OPACK, { _c: content, _rT: 0, _t: 3, _x: m._x }, name);
      } else if (content) {
        reply(content);
      }
      return;
    }
    if (this.phone === undefined) { this.phone = host.remote ? host.remote.attach(function (n, content) { self.event(n, content); }) : null; }
    if (this.phone && this.phone.act(m)) {
      if (m._t === 2) { reply({}); }
      return;
    }
    /* The phone subscribes with an event and waits for the state of what it named. */
    if (name === '_interest') { this.tellState(m._c && m._c._regEvents); return; }
    if (m._t !== 2) { return; }
    var empty = ['_systemInfo', '_sessionStop', '_touchStop', 'TVRCSessionStop',
      'FetchSupportedActionsEvent', 'FetchSiriRemoteInfo', 'FetchCurrentNowPlayingInfoEvent',
      'FetchUpNextInfoEvent', 'FetchCurrentTopShelfItemsEvent', 'PublishPresenceEvent',
      'SwitchActiveUserAccountEvent', 'FetchUserAccountsEvent', 'FetchLaunchableApplicationsEvent'];
    if (empty.indexOf(name) >= 0) {
      reply({});
      /* A real Apple TV answers this one empty and then sends the event. */
      if (this.phone && name === 'FetchCurrentNowPlayingInfoEvent') { this.event('NowPlayingInfo', this.media('NowPlayingInfo')); }
      return;
    }
    if (name === '_sessionStart') { reply({ _sid: crypto.randomBytes(2).readUInt16BE(0) + 1 }); return; }
    /* Without a touch device id the iPhone drops the remote (server.py handle__touchstart). */
    if (name === '_touchStart') { reply({ _i: 1 }); return; }
    if (name === 'TVRCSessionStart') {
      reply(m._c || {});
      this.event('MediaControlStatus', this.media('MediaControlStatus'));
      return;
    }
    if (name === 'FetchMediaControlStatus') { reply(this.media('MediaControlStatus')); return; }
    if (name === 'MediaControlCommand') { counters().keysIgnored += 1; reply({}); return; }
    if (name === 'FetchAttentionState') { reply({ state: 3 }); return; }
    /* With no remote, keys are acknowledged and dropped. */
    if (name === '_hidC' || name === '_mcc') { counters().keysIgnored += 1; reply({}); return; }
    this.send(E_OPACK, { _i: name, _x: m._x, _t: 3, _ec: 58822, _ed: 'RPErrorDomain', _em: 'No request handler' });
  };

  Connection.prototype.media = function (name) { return (this.phone && this.phone.answer(name)) || NO_MEDIA[name]; };

  Connection.prototype.tellState = function (names) {
    var self = this;
    if (!Array.isArray(names)) { return; }
    names.slice(0, MAX_SUBSCRIBED).forEach(function (name) {
      if (NO_MEDIA.hasOwnProperty(name)) { self.event(name, self.media(name)); }
    });
  };

  /* A pairing or a verification under way, or just ended well. */
  function engaged(c) { return c === pairing || c.verifying || c.phase === 'paired'; }

  /* At the cap: closes one connection of the address that holds the most unverified ones, the
     newcomer counted. Never a verified one, nor the only one of an address while it pairs or
     verifies. False: the newcomer is the one to go. */
  function makeRoom(newcomer) {
    var all = open.concat([newcomer]);
    var held = {};
    all.forEach(function (c) {
      if (!c.keys) { held['at ' + c.address] = (held['at ' + c.address] || 0) + 1; }
    });
    var spare = all.filter(function (c) { return !c.keys && !(held['at ' + c.address] === 1 && engaged(c)); });
    if (!spare.length) { return false; }
    function rank(c) { return c.phase === 'failed' || !engaged(c) ? 0 : 1; }
    spare.sort(function (a, b) {
      return held['at ' + b.address] - held['at ' + a.address] || rank(a) - rank(b) || all.indexOf(a) - all.indexOf(b);
    });
    if (spare[0] === newcomer) { return false; }
    spare[0].close('made room for another connection');
    return true;
  }

  function withinPace(address) {
    var d = device(address);
    if (take(d.connect, CONNECT_BURST, CONNECT_EVERY_MS)) { return true; }
    var known = (pairing && pairing.address === address) ||
      open.some(function (c) { return !!c.keys && c.address === address; });
    return known && take(d.reserve, RESERVE_BURST, RESERVE_EVERY_MS);
  }

  /* Asked at accept, before the connection has a socket object: false means close it unread. */
  function admit(address) {
    if (withinPace(address)) { return true; }
    counters().overPace = (counters().overPace || 0) + 1;
    return false;
  }

  function accept(socket) {
    var conn = new Connection(socket);
    connections += 1;
    conn.number = connections;
    note('in', 'connection opened', 0, { conn: conn.number });
    /* The side that ended it: an end or an error that comes from the socket is the phone's. */
    socket.on('end', function () { conn.endedBy = conn.endedBy || (conn.why ? 'the TV' : 'the phone'); });
    socket.on('error', function (e) { conn.endedBy = 'the phone'; conn.why = conn.why || 'socket error ' + e.code; host.fail('socket', e); conn.close(); });
    socket.on('close', function () {
      conn.endedBy = conn.endedBy || (conn.why ? 'the TV' : 'the phone');
      conn.why = conn.why || 'the connection ended';
      conn.close();
    });
    if (open.length >= MAX_CONNECTIONS && !makeRoom(conn)) { conn.close('too many connections'); return; }
    open.push(conn);
    counters().connections += 1;
    counters().openConnections = open.length;
    conn.deadline = setTimeout(function () {
      host.fail('handshake', new Error('no verified session after 120 s, connection closed'));
      conn.close('no verified session in time');
    }, HANDSHAKE_MS);
    socket.on('data', function (chunk) {
      try {
        conn.data(chunk);
      } catch (e) {
        host.fail('data', e);
        conn.close();
      }
    });
  }

  return {
    admit: admit,
    accept: accept,
    closeAll: function () { open.slice(0).forEach(function (c) { c.close(); }); }
  };
}

module.exports.createHandler = createHandler;
