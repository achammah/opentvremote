/* Memory of a repeated pairing value, the pairing kept over a restart (argument "keep"), what one other device may not take from the owner's phone,
   and checks for changes no other test saw. No socket: stand-in phones feed the real handler, and
   receiver.js runs with its sockets replaced. PAIR_ROOT points at another copy. */
var path = require('path');
var fs = require('fs');
var childProcess = require('child_process');


var crypto = require('crypto');
var root = process.env.PAIR_ROOT || path.join(__dirname, '..');
function lib(name) { return require(path.join(root, 'lib', name)); }
var opack = lib('opack.js');
var tlv8 = lib('tlv8.js');
var bplist = lib('bplist.js');
var mdns = lib('mdns.js');
var srp = lib('srp.js');
var bigint = lib('bigint.js');
var companion = lib('companion.js');
var textinput = lib('textinput.js');
var chacha = lib('chacha20poly1305.js');
var hkdf = lib('hkdf.js').hkdf;
var x25519 = lib('x25519.js');
var ed25519 = lib('ed25519.js');

/* A clock the checks can move forward; the handler reads the time through Date.now. */
var realNow = Date.now;
var skew = 0;
Date.now = function () { return realNow() + skew; };
/* Seconds that only go forward, whatever is done to the clock above. */
function real() { var t = process.hrtime(); return t[0] + t[1] / 1e9; }
/* Takes the real seconds since then off the clock: only what a check adds to skew has passed. 50 ms stay, so that
   the clock is not before the times that the program noted when the message arrived. */
function takeOff(since) { skew -= Math.max(0, real() - since - 0.05) * 1000; }

var failures = 0;
var count = 0;
function check(name, ok, note) {
  count += 1;
  if (!ok) { failures += 1; }
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (note ? ' - ' + note : ''));
}

/* The limits follow how long a plain child of this Node takes to start here and now. */
var startedAt = realNow();
childProcess.spawnSync(process.execPath, ['-e', '0']);
var START_MS = realNow() - startedAt;

/* ---- an SRP client, as the phone computes it (srptools context.py) ---- */
var N = new Buffer(/new Buffer\('(ffffffffffffffffc90f[0-9a-f]+)', 'hex'\)/.exec(
  fs.readFileSync(path.join(root, 'lib', 'srp.js'), 'utf8'))[1], 'hex');

function sha() {
  var h = crypto.createHash('sha512');
  var i;
  for (i = 0; i < arguments.length; i += 1) { h.update(arguments[i]); }
  return new Buffer(h.digest('hex'), 'hex');
}
function strip(b) {
  var i = 0;
  while (i < b.length - 1 && b[i] === 0) { i += 1; }
  return b.slice(i);
}
function pad(b) {
  var out = new Buffer(N.length);
  out.fill(0);
  b.copy(out, N.length - b.length);
  return out;
}
/* N - v, for 0 < v < N */
function negate(v) {
  var a = pad(v);
  var out = new Buffer(N.length);
  var borrow = 0;
  var i;
  var d;
  for (i = N.length - 1; i >= 0; i -= 1) {
    d = N[i] - a[i] - borrow;
    borrow = d < 0 ? 1 : 0;
    out[i] = (d + 256) & 255;
  }
  return out;
}

function srpClient(salt, B, pin) {
  var g = bigint.context(N);
  var five = new Buffer([5]);
  var a = crypto.randomBytes(32);
  a[0] |= 1;
  var A = strip(g.modPow(five, a));
  var u = strip(sha(pad(A), pad(B)));
  var x = strip(sha(salt, sha('Pair-Setup:' + pin)));
  var k = strip(sha(N, pad(five)));
  var t = strip(g.addMod(B, strip(negate(strip(g.mulMod(k, g.modPow(five, x)))))));
  var S = strip(g.mulMod(g.modPow(t, a), g.modPow(g.modPow(t, x), u)));
  var K = sha(S);
  var hn = sha(N);
  var hg = sha(five);
  var mix = new Buffer(hn.length);
  var i;
  for (i = 0; i < hn.length; i += 1) { mix[i] = hn[i] ^ hg[i]; }
  return { A: A, K: K, proof: sha(strip(mix), strip(sha('Pair-Setup')), salt, A, B, K) };
}

/* ---- stand-in phones talking to the handler through fake sockets ---- */
function header(type, length) { return new Buffer([type, (length >> 16) & 255, (length >> 8) & 255, length & 255]); }

function frame(type, pairs) {
  var body = opack.pack({ _pd: tlv8.write(pairs) });
  return Buffer.concat([header(type, body.length), body]);
}

function until(test) {
  return new Promise(function (resolve, reject) {
    var end = realNow() + 60000 + 10 * START_MS;
    (function again() {
      if (test()) { resolve(); return; }
      if (realNow() > end) { reject(new Error('no answer')); return; }
      setTimeout(again, 10);
    }());
  });
}

function world() {
  var seed = crypto.randomBytes(32);
  var phoneSeed = crypto.randomBytes(32);
  var w = { failures: [], peers: {} };
  w.status = { code: null, counters: { connections: 0, openConnections: 0, verifyStarted: 0, verified: 0, unknownPhone: 0,
    badSignature: 0, keysIgnored: 0, keepAlives: 0, otherFrames: 0, setupStarted: 0, wrongCode: 0, paired: 0 }, messages: {}, trace: [] };
  w.handler = companion.createHandler({
    name: 'Frame TV',
    identity: { id: 'TV-ID', seed: seed, publicKey: ed25519.publicKey(seed), altIRK: new Buffer(16), accountID: 'A',
      wifiMAC: new Buffer(6), mac: new Buffer(6) },
    status: w.status,
    textInput: textinput.create({ onText: function () {}, onSubmit: function () {}, changed: function () {} }),
    peer: function () { return ed25519.publicKey(phoneSeed); },
    savePeer: function (id, key) { w.peers[id] = key; },
    step: function () {},
    fail: function (where, e) { w.failures.push(where + ': ' + e.message); },
    timed: function (name, fn) { return fn(); }
  });

  w.connect = function (address) {
    return standIn(w.handler, address, phoneSeed, 'PHONE');
  };
  return w;
}

/* One stand-in phone on a connection of its own, given to the handler or, with its sockets
   replaced, to receiver.js. */
function standIn(handler, address, phoneSeed, phoneId) {
    var listeners = {};
    var phone = { closed: false, out: [] };
    var socket = {
      remoteAddress: address || '192.0.2.10',
      on: function (name, fn) { listeners[name] = fn; },
      write: function (data) { phone.out.push(data); },
      end: function () { phone.closed = true; },
      destroy: function () { phone.closed = true; }
    };
    /* As receiver.js does at accept; an older copy has nothing to ask. */
    if (handler.admit && !handler.admit(socket.remoteAddress)) { phone.closed = true; } else { handler.accept(socket); }
    phone.raw = function (data) { phone.sentAt = real(); if (listeners.data) { listeners.data(data); } };
    phone.close = function () { listeners.close(); };
    function answer() {
      return until(function () { return phone.out.length || phone.closed; }).then(function () {
        return phone.out.length ? tlv8.read(opack.unpack(phone.out.shift().slice(4))._pd) : null;
      });
    }
    /* Resolves with the answer to the first pairing message. */
    phone.m1 = function () {
      phone.raw(frame(3, [[0, new Buffer([0])], [6, new Buffer([1])]]));
      return answer();
    };
    phone.m3 = function (m2, pin) {
      var c = srpClient(m2[2], m2[3], pin);
      phone.srp = c;
      phone.raw(frame(4, [[6, new Buffer([3])], [3, c.A], [4, c.proof]]));
      return answer();
    };
    phone.m5 = function () {
      var K = phone.srp.K;
      var id = new Buffer(phoneId);
      var key = hkdf(K, 'Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', 32);
      var x = hkdf(K, 'Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', 32);
      var ltpk = ed25519.publicKey(phoneSeed);
      var inner = tlv8.write([[1, id], [3, ltpk], [10, ed25519.sign(phoneSeed, Buffer.concat([x, id, ltpk]))]]);
      phone.raw(frame(4, [[6, new Buffer([5])], [5, chacha.encrypt(key, new Buffer('PS-Msg05'), inner, null)]]));
      return answer();
    };
    phone.pv1 = function () {
      phone.secret = crypto.randomBytes(32);
      phone.mine = x25519.publicKey(phone.secret);
      phone.raw(frame(5, [[6, new Buffer([1])], [3, phone.mine]]));
      return answer();
    };
    phone.verify = function () {
      return phone.pv1().then(function (m2) {
        var theirs = m2[3];
        var shared = x25519.x25519(phone.secret, theirs);
        var key = hkdf(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32);
        /* The TV signs with its long-term key: what the phone kept from the pairing must match. */
        phone.tv = tlv8.read(chacha.decrypt(key, new Buffer('PV-Msg02'), m2[5], null));
        phone.tvSigned = Buffer.concat([theirs, phone.tv[1], phone.mine]);
        var id = new Buffer(phoneId);
        var sealed = chacha.encrypt(key, new Buffer('PV-Msg03'), tlv8.write([[1, id],
          [10, ed25519.sign(phoneSeed, Buffer.concat([phone.mine, id, theirs]))]]), null);
        phone.raw(frame(6, [[6, new Buffer([3])], [5, sealed]]));
        return answer();
      });
    };
    return phone;
}

function gotCode(r) { return !!r && !r[7] && !!r[3]; }
function heldOff(r) { return !!r && !!r[7] && r[7][0] === 3; }
function wrongOf(code) { return ('000' + ((Number(code) + 1) % 10000)).slice(-4); }
function shown(r) { return gotCode(r) ? 'code' : heldOff(r) ? 'held off' : r ? 'other answer' : 'closed'; }
function times(n, fn) {
  var out = [];
  var i;
  for (i = 0; i < n; i += 1) { out.push(fn(i)); }
  return out;
}
function inTurn(n, fn) {
  var out = [];
  var p = Promise.resolve();
  times(n, function (i) {
    p = p.then(function () { return fn(i); }).then(function (v) { out.push(v); });
  });
  return p.then(function () { return out; });
}

var cases = [];
function test(name, fn) { cases.push({ name: name, fn: fn }); }
/* The checks of the kept file run alone, with the argument "keep". */
var kept = [];
/* The checks of the last round run alone too, with the argument "round". */
var round = [];
function roundTest(name, fn) { round.push({ name: name, fn: fn }); }
function keepTest(name, fn) { kept.push({ name: name, fn: fn }); }

/* ---- 1. the memory of a repeated value. First, while the process is still small. ---- */
test('one tag 21800 times in a first message: refused, under 20 MB more', function (name) {
  var w = world();
  var phone = w.connect();
  var pd = new Buffer(21800 * 3);
  var i;
  for (i = 0; i < 21800; i += 1) { pd[i * 3] = 0; pd[i * 3 + 1] = 1; pd[i * 3 + 2] = 97; }
  var body = Buffer.concat([new Buffer([0xe1, 0x43]), new Buffer('_pd'), new Buffer([0x92, pd.length & 255, pd.length >> 8]), pd]);
  var before = process.memoryUsage().rss;
  var t0 = realNow();
  phone.raw(Buffer.concat([header(3, body.length), body]));
  var took = realNow() - t0;
  var more = Math.round((process.memoryUsage().rss - before) / 1048576);
  check(name, phone.closed && more < 20 && /TLV list too long/.test(w.failures.join()),
    (phone.closed ? 'closed' : 'still open') + ', ' + more + ' MB more, ' + took + ' ms, ' + (w.failures[0] || 'no error'));
});

/* ---- changes no other test saw ---- */
test('TLV8 refuses a value cut short', function (name) {
  var ok = false;
  try { tlv8.read(new Buffer([3, 5, 1, 2])); } catch (e) { ok = /cut short/.test(e.message); }
  check(name, ok);
});

test('a property list of more than 4096 objects is refused', function (name) {
  function parsed(n) {
    try { bplist.parse(bplist.write(times(n, function () { return 1; }))); return 'read'; } catch (e) { return e.message; }
  }
  var small = parsed(4000);
  var big = parsed(4200);
  check(name, small === 'read' && big !== 'read', '4000: ' + small + '; 4200: ' + big);
});

test('an mDNS response that names our service is not answered', function (name) {
  var labels = '_companion-link._tcp.local'.split('.').map(function (l) {
    return Buffer.concat([new Buffer([l.length]), new Buffer(l)]);
  });
  var query = Buffer.concat([new Buffer([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])].concat(labels, [new Buffer([0, 0, 12, 0, 1])]));
  var asked = mdns.asksForUs(query, 'Frame TV');
  query[2] = 0x84;
  check(name, asked === true && mdns.asksForUs(query, 'Frame TV') === false, 'query ' + asked);
});

test('an SRP proof that is empty, cut or longer is refused', function (name) {
  var server = new srp.Server('1234');
  server.makeVerifier();
  server.makePublic();
  var client = srpClient(server.salt, server.B, '1234');
  server.takeClientPublic(client.A);
  var bad = [new Buffer(0), client.proof.slice(0, 32), Buffer.concat([client.proof, new Buffer([0])])];
  var accepted = bad.filter(function (p) { return !!server.checkProof(p); }).map(function (p) { return p.length; });
  var right = !!server.checkProof(client.proof);
  check(name, right && accepted.length === 0, 'right proof ' + right + ', accepted wrong lengths [' + accepted + ']');
});

test('a verified phone is never pushed out', function (name) {
  var w = world();
  var phones = times(8, function () { return w.connect('192.0.2.10'); });
  return inTurn(8, function (i) { return phones[i].verify(); }).then(function () {
    var same = w.connect('192.0.2.10');
    var other = w.connect('192.0.2.66');
    var closed = phones.filter(function (p) { return p.closed; }).length;
    check(name, w.status.counters.verified === 8 && closed === 0 && same.closed && other.closed,
      w.status.counters.verified + ' verified, ' + closed + ' of them closed');
  });
});

test('a whole pairing succeeds and its code then leaves the status', function (name) {
  var w = world();
  var phone = w.connect();
  var code;
  return phone.m1().then(function (m2) {
    code = w.status.code;
    return phone.m3(m2, code);
  }).then(function () { return phone.m5(); }).then(function (m6) {
    check(name, !!code && !!m6 && !!m6[5] && w.status.counters.paired === 1 && !!w.peers.PHONE && w.status.code === null,
      'paired ' + w.status.counters.paired + ', code ' + (w.status.code === null ? 'gone' : 'still there'));
  });
});

function guess(w, address) {
  var phone = w.connect(address);
  return phone.m1().then(function (m2) {
    if (!gotCode(m2)) { phone.close(); return shown(m2); }
    return phone.m3(m2, wrongOf(w.status.code)).then(function (m4) {
      w.proofAt = phone.sentAt;
      phone.close();
      return m4 && m4[7] && m4[7][0] === 2 ? 'evaluated' : shown(m4);
    });
  });
}

test('after 10 wrong codes: nothing for 60 s, then one, whatever the address', function (name) {
  var w = world();
  var first;
  var early;
  return inTurn(10, function (i) { return guess(w, '192.0.2.' + (20 + i % 2)); }).then(function (r) {
    first = r.filter(function (x) { return x === 'evaluated'; }).length;
    skew += 55000;
    return guess(w, '192.0.2.99');
  }).then(function (r) {
    early = r;
    skew += 6000;
    return inTurn(2, function (i) { return guess(w, '192.0.2.' + (30 + i)); });
  }).then(function (late) {
    check(name, first === 10 && early === 'held off' && late.join() === 'evaluated,held off',
      first + ' evaluated; after 55 s ' + early + '; after 61 s ' + late.join(', '));
  });
});

test('submitted text is not in the status sent to another address', function (name) {
  var http = require('http');
  var net = require('net');
  var dgram = require('dgram');
  var real = [http.createServer, net.createServer, dgram.createSocket];
  var handler;
  var quiet = { on: function () {}, listen: function () {}, close: function () {}, bind: function () {},
    send: function () {}, address: function () {} };
  http.createServer = function (fn) { handler = fn; return quiet; };
  net.createServer = function () { return quiet; };
  dgram.createSocket = function () { return quiet; };
  var token = crypto.randomBytes(16).toString('hex');
  process.env.REMOTE_TOKEN = token;
  process.env.REMOTE_IFACE = '127.0.0.1';
  var service = require(path.join(root, 'receiver.js'));
  var status = function (from) {
    var body = '';
    handler({ method: 'GET', url: '/status?token=' + token, connection: { remoteAddress: from } },
      { writeHead: function () {}, end: function (s) { body = s; } });
    return JSON.parse(body);
  };
  try {
    service.onStart();
    service.setFieldOpen(true, '');
    var client = { textSession: false, event: function () {} };
    service.textInput.message(client, { _i: '_tiStart', _t: 2, _x: 1, _c: {} });
    ['SENT-WORD', '\n'].forEach(function (text) {
      var U = bplist.Uid;
      service.textInput.message(client, { _i: '_tiC', _t: 1, _x: 2, _c: { _tiV: 1, _tiD: bplist.write({
        $top: { textOperations: new U(1) },
        $objects: ['$null', { keyboardOutput: new U(2), inputSourceState: new U(0) }, { insertionText: text }] }) } });
    });
    var here = status('127.0.0.1');
    var there = status('192.0.2.77');
    service.onExit();
    check(name, here.submitted === 'SENT-WORD' && there.submitted === undefined && !!there.steps,
      'here ' + (here.submitted === 'SENT-WORD' ? 'has it' : 'lacks it') + ', another address ' +
      (there.submitted === undefined ? 'lacks it' : 'has it'));
  } finally {
    http.createServer = real[0];
    net.createServer = real[1];
    dgram.createSocket = real[2];
  }
});

/* ---- one other device must not stop the owner's phone ---- */
var OWNER = '192.0.2.10';
var OTHER = '192.0.2.66';

test('at the cap the address with the most unverified connections loses one', function (name) {
  var w = world();
  var mine = w.connect(OWNER);
  var others = times(30, function () { return w.connect(OTHER); });
  var open = others.filter(function (p) { return !p.closed; }).length;
  check(name, !mine.closed && open === 7, 'owner closed ' + mine.closed + ', other holds ' + open);
});

test('at the cap the only connection of an address that is verifying stays', function (name) {
  var w = world();
  var mine = w.connect(OWNER);
  mine.pv1();
  times(30, function () { return w.connect(OTHER).pv1(); });
  check(name, !mine.closed, 'closed ' + mine.closed);
});

test('pairing starts are paced for each address alone', function (name) {
  var w = world();
  /* A second start on one connection ends it at once: no sums, one start used. */
  return inTurn(13, function () {
    var p = w.connect(OTHER);
    return p.m1().then(function (r) { p.close(); return shown(r); });
  }).then(function (got) {
    var p = w.connect(OWNER);
    return p.m1().then(function (r) {
      p.close();
      var codes = got.filter(function (x) { return x === 'code'; }).length;
      check(name, codes === 12 && got[12] === 'held off' && gotCode(r), codes + ' codes for the other, then ' + got[12] +
        '; the owner: ' + shown(r));
    });
  });
});

test('pair-verify starts are paced for each address alone', function (name) {
  var w = world();
  return inTurn(30, function () {
    var p = w.connect(OTHER);
    return p.pv1().then(function (r) { p.close(); return r && !r[7]; });
  }).then(function (got) {
    var answered = got.filter(Boolean).length;
    var p = w.connect(OWNER);
    return p.verify().then(function () {
      check(name, answered >= 20 && answered < 30 && w.status.counters.verified === 1,
        answered + ' of 30 answered for the other; the owner verified ' + w.status.counters.verified);
    });
  });
});

/* ---- the pairing place: turns of 30 s ---- */
function ask(w, address) {
  var phone = w.connect(address);
  return phone.m1().then(function (r) { return { phone: phone, r: r, got: gotCode(r), told: r && r[8] ? r[8].readUInt16LE(0) : null }; });
}
/* The same, but the sums of a pairing take no time on the clock: on a slow computer they last some seconds, and a
   check of a told wait would count them. The program reads the clock when the message arrives, before the sums. */
function askAtOnce(w, address) {
  return ask(w, address).then(function (a) { takeOff(a.phone.sentAt); return a; });
}
/* Runs step(i) until it says true, at most n times. */
function until30(n, step) {
  var done = false;
  return inTurn(n, function (i) {
    if (done) { return null; }
    return step(i).then(function (stop) { if (stop) { done = true; } });
  }).then(function () { return done; });
}

[false, true].forEach(function (left) {
  test((left ? 'the owner left the code screen once after 35 s' : 'the owner never left') +
    '; another device holds the place in silence and asks again every 20 s; the owner gets a code within 40 s', function (name) {
    var w = world();
    var seconds = null;
    var start = !left ? Promise.resolve() : ask(w, OWNER).then(function (o) { skew += 35000; o.phone.close(); });
    return start.then(function () { return ask(w, OTHER); }).then(function () {
      return until30(18, function (i) {
        skew += 20000;
        return ask(w, OTHER).then(function (a) {
          a.phone.close();
          return ask(w, OWNER).then(function (mine) {
            if (mine.got) { seconds = (i + 1) * 20; } else { mine.phone.close(); }
            return mine.got;
          });
        });
      });
    }).then(function () { check(name, seconds !== null && seconds <= 40, seconds === null ? 'never in 360 s' : 'code after ' + seconds + ' s'); });
  });
});

test('alone, a phone whose older connection stays open gets a code when it starts again', function (name) {
  var w = world();
  return ask(w, OWNER).then(function (first) {
    skew += 5000;
    return ask(w, OWNER).then(function (again) {
      check(name, first.got && again.got && first.phone.closed, 'first ' + shown(first.r) + ', again ' + shown(again.r) +
        ', older closed ' + first.phone.closed);
    });
  });
});

test('a holder is not pushed out before 30 s, whatever either address did before, and is at 30 s', function (name) {
  var w = world();
  var seen = [];
  return inTurn(4, function () { return ask(w, OTHER).then(function (a) { skew += 8000; a.phone.close(); }); }).then(function () {
    skew += 61000;
    return ask(w, OTHER);
  }).then(function (holder) {
    skew += 28000;
    return ask(w, OWNER).then(function (early) {
      seen.push(shown(early.r));
      early.phone.close();
      skew += 2000;
      return ask(w, OWNER);
    }).then(function (due) {
      seen.push(shown(due.r), holder.phone.closed ? 'holder closed' : 'holder open');
      check(name, seen.join() === 'held off,code,holder closed', 'at 28 s, at 30 s: ' + seen.join(', '));
    });
  });
});

test('a holder that sent the proof of the code is not pushed out', function (name) {
  var w = world();
  var mine;
  var code;
  return ask(w, OWNER).then(function (a) {
    mine = a.phone;
    code = w.status.code;
    return mine.m3(a.r, code);
  }).then(function () {
    skew += 40000;
    return ask(w, OTHER);
  }).then(function (other) {
    return mine.m5().then(function (m6) {
      check(name, !other.got && !!m6 && !!m6[5] && w.status.counters.paired === 1,
        'the other: ' + shown(other.r) + '; paired ' + w.status.counters.paired);
    });
  });
});

test('a device that leaves and takes the place again at once, 20 times: the owner gets a code within 40 s', function (name) {
  var w = world();
  var holding = null;
  var seconds = null;
  return ask(w, OTHER).then(function (a) {
    holding = a.phone;
    return until30(20, function (i) {
      return ask(w, OWNER).then(function (mine) {
        if (mine.got) { seconds = i * 10; return true; }
        mine.phone.close();
        holding.close();
        return ask(w, OTHER).then(function (again) { holding = again.phone; skew += 10000; return false; });
      });
    });
  }).then(function () { check(name, seconds !== null && seconds <= 40, seconds === null ? 'never' : 'code after ' + seconds + ' s'); });
});

test('a device that starts its own holding again every 10 s: the owner gets a code within 40 s', function (name) {
  var w = world();
  var seconds = null;
  return ask(w, OTHER).then(function () {
    return until30(12, function (i) {
      skew += 10000;
      return ask(w, OTHER).then(function () { return ask(w, OWNER); }).then(function (mine) {
        if (mine.got) { seconds = (i + 1) * 10; } else { mine.phone.close(); }
        return mine.got;
      });
    });
  }).then(function () { check(name, seconds !== null && seconds <= 40, seconds === null ? 'never' : 'code after ' + seconds + ' s'); });
});

test('two addresses in turn for 5 minutes: neither is refused for more than 60 s in a row', function (name) {
  var w = world();
  var side = [{ at: OWNER, phone: null, since: 0, refusedFrom: null, longest: 0, codes: 0 },
    { at: OTHER, phone: null, since: 0, refusedFrom: null, longest: 0, codes: 0 }];
  var t = 0;
  function turn(x) {
    if (x.phone && !x.phone.closed) {
      if (t - x.since < 40) { return Promise.resolve(); }
      x.phone.close();
      x.phone = null;
      return Promise.resolve();
    }
    return ask(w, x.at).then(function (a) {
      if (a.got) { x.phone = a.phone; x.since = t; x.codes += 1; x.refusedFrom = null; return; }
      a.phone.close();
      if (x.refusedFrom === null) { x.refusedFrom = t; }
      x.longest = Math.max(x.longest, t - x.refusedFrom);
    });
  }
  return inTurn(60, function (i) {
    t = i * 5;
    skew += 5000;
    return turn(side[0]).then(function () { return turn(side[1]); });
  }).then(function () {
    check(name, side.every(function (x) { return x.longest <= 60 && x.codes >= 2; }),
      side.map(function (x) { return x.codes + ' codes, longest refused ' + x.longest + ' s'; }).join('; '));
  });
});

test('each refusal of a pairing start tells the true wait', function (name) {
  var w = world();
  var told = {};
  var since;
  var paceWant;
  function near(v, want) { return v !== null && Math.abs(v - want) <= 1; }
  return askAtOnce(w, OTHER).then(function () {
    skew += 10000;
    return askAtOnce(w, OWNER);
  }).then(function (a) {
    told.held = a.told;
    a.phone.close();
    skew += 700000;
    /* 12 starts of one address at once, then the pace: the next is free 10 s after. */
    since = Date.now();
    return inTurn(13, function () { return askAtOnce(w, '192.0.2.90').then(function (p) { p.phone.close(); told.pace = p.told; }); });
  }).then(function () {
    /* The next start is free 10 s after the first of the burst, whose sums took real time. */
    paceWant = 10 - (Date.now() - since) / 1000;
    skew += 700000;
    return inTurn(10, function (i) { return guess(w, '192.0.2.' + (40 + i)); });
  }).then(function () {
    /* The wait began when the last wrong code arrived. */
    takeOff(w.proofAt);
    skew += 25000;
    return askAtOnce(w, OWNER);
  }).then(function (a) {
    told.codes = a.told;
    check(name, near(told.held, 20) && Math.abs(told.pace - paceWant) <= 1 && near(told.codes, 35),
      'held ' + told.held + ' (20), pace ' + told.pace + ' (' + paceWant.toFixed(1) + '), code limit ' + told.codes + ' (35)');
  });
});

test('another device asked once while the owner held the place and never comes back: the owner leaves, returns after 5 s, code at once', function (name) {
  var w = world();
  var first;
  return ask(w, OWNER).then(function (o) {
    first = o;
    skew += 10000;
    return ask(w, OTHER);
  }).then(function (x) {
    x.phone.close();
    skew += 1000;
    first.phone.close();
    skew += 5000;
    return ask(w, OWNER);
  }).then(function (mine) { check(name, mine.got, shown(mine.r) + (mine.told ? ', told ' + mine.told + ' s' : '')); });
});

/* A device that sends a first message twice on each connection, so that it takes the place and
   drops it, every few seconds, for the given time. */
function repeats(w, seconds) {
  return inTurn(seconds / 5, function () {
    return askAtOnce(w, OTHER).then(function (a) {
      a.phone.raw(frame(3, [[0, new Buffer([0])], [6, new Buffer([1])]]));
      skew += 5000;
    });
  });
}

test('a device that repeats first messages for more than 30 s: the owner gets a code at the first try', function (name) {
  var w = world();
  return repeats(w, 40).then(function () { return ask(w, OTHER); }).then(function () {
    return ask(w, OWNER);
  }).then(function (mine) { check(name, mine.got, shown(mine.r) + (mine.told ? ', told ' + mine.told + ' s' : '')); });
});

test('a device that began less than 30 s ago: the owner is told the seconds left, and gets a code after them', function (name) {
  var w = world();
  var first;
  return repeats(w, 10).then(function () { return askAtOnce(w, OTHER); }).then(function () {
    return askAtOnce(w, OWNER);
  }).then(function (mine) {
    first = mine;
    mine.phone.close();
    skew += (mine.told || 0) * 1000;
    return askAtOnce(w, OWNER);
  }).then(function (again) {
    check(name, !first.got && Math.abs(first.told - 20) <= 1 && again.got,
      'first ' + shown(first.r) + ', told ' + first.told + ' s (20 left); after that wait ' + shown(again.r));
  });
});

test('the owner is pushed out only when its row is 30 s old: 20 s held, 5 s away, back: 5 s more', function (name) {
  var w = world();
  var back;
  var early;
  return askAtOnce(w, OWNER).then(function (a) {
    skew += 20000;
    a.phone.close();
    skew += 5000;
    return askAtOnce(w, OWNER);
  }).then(function (a) {
    back = a.phone;
    return askAtOnce(w, OTHER);
  }).then(function (b) {
    early = b;
    b.phone.close();
    skew += 5000;
    return askAtOnce(w, OTHER);
  }).then(function (b) {
    check(name, !early.got && Math.abs(early.told - 5) <= 1 && b.got && back.closed,
      'the other at once: ' + shown(early.r) + ', told ' + early.told + ' s; 5 s on: ' + shown(b.r));
  });
});

[[35000, 1], [11000, 3], [10000, 1]].forEach(function (c) {
  test('alone, a phone that left the code screen (' + c[0] / 1000 + ' s, ' + c[1] + ' times) pairs at once', function (name) {
    var w = world();
    return inTurn(c[1], function () {
      var p = w.connect(OWNER);
      return p.m1().then(function (r) { skew += c[0]; p.close(); return shown(r); });
    }).then(function (left) {
      var p = w.connect(OWNER);
      return p.m1().then(function (r) {
        p.close();
        check(name, gotCode(r), 'left ' + left.join(', ') + '; then at once: ' + shown(r));
      });
    });
  });
});

test('two addresses that both left the place do not shut each other out', function (name) {
  var w = world();
  function hold(address, ms) {
    var p = w.connect(address);
    return p.m1().then(function (r) { skew += ms; p.close(); return shown(r); });
  }
  return hold(OWNER, 11000).then(function () { return hold(OTHER, 40000); }).then(function () {
    return hold(OWNER, 0);
  }).then(function (mine) {
    check(name, mine === 'code', 'the owner, who left less: ' + mine);
  });
});

test('a refused pair-verify start tells the wait that is true', function (name) {
  var w = world();
  var told = null;
  return inTurn(30, function () {
    var p = w.connect(OTHER);
    return p.pv1().then(function (r) { p.close(); if (r && r[7] && told === null) { told = r[8][0] + 256 * (r[8][1] || 0); } });
  }).then(function () { check(name, told === 1, 'told ' + told + ' s; one start is free each second'); });
});

test('new connections are paced for each address alone, with a reserve for a verified one', function (name) {
  var w = world();
  function burst(address, n) {
    return times(n, function () {
      var p = w.connect(address);
      var refused = p.closed;
      if (!refused) { p.close(); }
      return !refused;
    }).filter(Boolean).length;
  }
  var first = burst(OTHER, 100);
  var owner = burst(OWNER, 1);
  skew += 5000;
  var refill = burst(OTHER, 100);
  var since = Date.now();
  var mine = w.connect(OWNER);
  return mine.verify().then(function () {
    var more = burst(OWNER, 100);
    /* 30 of the 32 are left, plus 8 in reserve, plus one for each second the verification took. */
    var spare = Math.ceil((Date.now() - since) / 1000);
    check(name, first === 32 && owner === 1 && refill === 5 && more >= 30 + 8 && more <= 30 + 8 + spare,
      first + ' of 100 at once for the other; the owner ' + owner + '; after 5 s ' + refill + '; with a verified connection ' + more);
  });
});

/* ---- the accept hook of receiver.js, with its sockets replaced ---- */
test('an error inside the accept hook closes the connection, is recorded once, and the program goes on', function (name) {
  var http = require('http');
  var net = require('net');
  var dgram = require('dgram');
  var real = [http.createServer, net.createServer, dgram.createSocket];
  var page;
  var given = 0;
  var handle = { onconnection: function () { given += 1; } };
  var quiet = { on: function () {}, listen: function () {}, close: function () {}, bind: function () {},
    send: function () {}, address: function () {} };
  var listening;
  var server = { _handle: handle, close: function () {}, address: function () { return { port: 49153 }; },
    on: function (event, fn) { if (event === 'listening') { listening = fn; } },
    listen: function () { listening(); } };
  http.createServer = function (fn) { page = fn; return quiet; };
  net.createServer = function () { return server; };
  dgram.createSocket = function () { return quiet; };
  var token = crypto.randomBytes(16).toString('hex');
  process.env.REMOTE_TOKEN = token;
  process.env.REMOTE_IFACE = '127.0.0.1';
  var service = require(path.join(root, 'receiver.js'));
  var closed = 0;
  var thrown = 0;
  function connection(broken) {
    var client = {
      getpeername: function (out) { if (broken) { throw new Error('planted'); } out.address = '192.0.2.10'; },
      close: function () { closed += 1; }
    };
    try { handle.onconnection(0, client); } catch (e) { thrown += 1; }
  }
  try {
    service.onStart();
    times(3, function () { connection(true); });
    connection(false);
    var body = '';
    page({ method: 'GET', url: '/status?token=' + token, connection: { remoteAddress: '127.0.0.1' } },
      { writeHead: function () {}, end: function (s) { body = s; } });
    var said = JSON.parse(body).errors.filter(function (e) { return /planted/.test(e); }).length;
    service.onExit();
    check(name, closed === 3 && thrown === 0 && said === 1 && given === 1,
      closed + ' of 3 closed, ' + thrown + ' errors let out, recorded ' + said + ' time(s), then a good one passed on: ' + given);
  } finally {
    http.createServer = real[0];
    net.createServer = real[1];
    dgram.createSocket = real[2];
  }
});

/* ---- part C of the fourth check: changes no test without a socket saw ---- */
/* The addresses seen are kept up to 64. A first address uses up its pairing starts. */
function exhaust(w, address) {
  return inTurn(13, function () { return ask(w, address).then(function (a) { skew += 1; a.phone.close(); return a.got; }); });
}
function others(w, n) { times(n, function (i) { skew += 1; w.connect('198.18.' + Math.floor(i / 200) + '.' + (i % 200)).close(); }); }

test('the table of addresses is bounded: after 64 others the oldest is forgotten', function (name) {
  var w = world();
  return exhaust(w, OTHER).then(function () {
    others(w, 64);
    return ask(w, OTHER);
  }).then(function (a) { check(name, a.got, shown(a.r)); });
});

test('a full table forgets the address seen longest ago, not the newest', function (name) {
  var w = world();
  others(w, 63);
  return exhaust(w, OTHER).then(function () {
    skew += 1;
    w.connect('198.19.9.9').close();
    return ask(w, OTHER);
  }).then(function (a) { check(name, !a.got, 'the newest, its starts used up: ' + shown(a.r)); });
});

test('the reserve of connections is only for the address that has a verified one', function (name) {
  var w = world();
  return w.connect(OWNER).verify().then(function () {
    var got = times(100, function () {
      var p = w.connect(OTHER);
      var refused = p.closed;
      if (!refused) { p.close(); }
      return !refused;
    }).filter(Boolean).length;
    check(name, got === 32, got + ' of 100 for another address (32)');
  });
});

test('at the cap, with one connection per address, the one that is verifying stays', function (name) {
  var w = world();
  var mine = w.connect(OWNER);
  return mine.pv1().then(function () {
    var rest = times(8, function (i) { return w.connect('198.19.1.' + i); });
    check(name, !mine.closed && rest.filter(function (p) { return p.closed; }).length === 1,
      'verifying closed ' + mine.closed);
  });
});

test('an SRP public value longer than the group is refused', function (name) {
  var server = new srp.Server('1234');
  server.makeVerifier();
  server.makePublic();
  var long = Buffer.concat([new Buffer([0]), new Buffer(384)]);
  long.fill(7, 1);
  var said = 'accepted';
  try { server.takeClientPublic(long); } catch (e) { said = e.message; }
  check(name, said === 'client public value refused', long.length + ' bytes: ' + said);
});

test('starting again, however often, gives no code more: 10 in 10 minutes, then one a minute', function (name) {
  var w = world();
  var held = [];
  /* Three starts of one address, each taking the place over, then a proof on all three. */
  function guesses(address) {
    var conns = [];
    var answers = [];
    return inTurn(3, function (i) {
      return ask(w, address).then(function (a) { conns[i] = a.phone; answers[i] = a; });
    }).then(function () {
      if (!answers[2].got) { conns.forEach(function (c) { c.close(); }); return null; }
      var pin = wrongOf(w.status.code);
      return inTurn(2, function (i) {
        return answers[i].got ? conns[i].m3(answers[i].r, pin) : null;
      }).then(function () {
        var last = conns[2].m3(answers[2].r, pin);
        /* While that proof is being checked, the same address may not start again. */
        return ask(w, address).then(function (again) {
          held.push(!again.got);
          again.phone.close();
          return last;
        });
      }).then(function () { conns.forEach(function (c) { c.close(); }); });
    });
  }
  function upTo(n, from) { return inTurn(n, function (i) { return guesses('192.0.2.' + (from + i)); }); }
  var first;
  var early;
  return upTo(14, 40).then(function () {
    first = w.status.counters.wrongCode;
    skew += 55000;
    return upTo(2, 60);
  }).then(function () {
    early = w.status.counters.wrongCode;
    skew += 6000;
    return upTo(3, 70);
  }).then(function () {
    var late = w.status.counters.wrongCode;
    check(name, first === 10 && early === 10 && late === 11 && held.length === 11 && held.every(Boolean),
      first + ' evaluated by 42 starts; after 55 s ' + early + '; after 61 s ' + late + '; ' + held.length +
      ' starts during a check, all refused ' + held.every(Boolean));
  });
});

/* ---- keeping the pairing over a restart: receiver.js with its sockets replaced ---- */
var SCRATCH = path.join(__dirname, '..', 'scratch', 'state-tests-' + process.pid);
function freshDir() {
  [path.dirname(SCRATCH), SCRATCH].forEach(function (d) { try { fs.mkdirSync(d); } catch (e) { if (e.code !== 'EEXIST') { throw e; } } });
  var dir = path.join(SCRATCH, crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(dir);
  return dir;
}
function removeAll(p) {
  if (fs.statSync(p).isDirectory()) {
    fs.chmodSync(p, 448);
    fs.readdirSync(p).forEach(function (n) { removeAll(path.join(p, n)); });
    fs.rmdirSync(p);
  } else {
    fs.unlinkSync(p);
  }
}

/* A freshly loaded receiver.js, as after a restart. give: { env: path } or { option: path }. */
function startService(give, program) {
  var http = require('http');
  var net = require('net');
  var dgram = require('dgram');
  var real = [http.createServer, net.createServer, dgram.createSocket];
  var page;
  var accept;
  var quiet = { on: function () {}, listen: function () {}, close: function () {}, bind: function () {},
    send: function () {}, address: function () {} };
  /* The status page is the first one made; with a page's token there is a second. */
  http.createServer = function (fn) { page = page || fn; return quiet; };
  net.createServer = function (fn) { accept = fn; return quiet; };
  dgram.createSocket = function () { return quiet; };
  var token = crypto.randomBytes(16).toString('hex');
  process.env.REMOTE_TOKEN = token;
  process.env.REMOTE_IFACE = '127.0.0.1';
  delete process.env.REMOTE_STATE;
  if (give.env) { process.env.REMOTE_STATE = give.env; }
  var file = require.resolve(program || path.join(root, 'receiver.js'));
  delete require.cache[file];
  delete require.cache[path.join(path.dirname(file), 'receiver.js')];
  var service = require(file);
  try {
    if (give.option && service.setStateFile) { service.setStateFile(give.option); }
    if (give.folders && service.setStateFolders) { service.setStateFolders(give.folders); }
    service.onStart();
  } finally {
    http.createServer = real[0];
    net.createServer = real[1];
    dgram.createSocket = real[2];
    delete process.env.REMOTE_STATE;
  }
  var tv = { handler: { accept: accept }, stop: service.onExit, page: page };
  tv.status = function () {
    var body = '';
    page({ method: 'GET', url: '/status?token=' + token, connection: { remoteAddress: '127.0.0.1' } },
      { writeHead: function () {}, end: function (s) { body = s; } });
    return JSON.parse(body);
  };
  return tv;
}
function newPhone(id) { return { id: id || 'PHONE', seed: crypto.randomBytes(32) }; }
function connectTo(tv, who) { return standIn(tv.handler, OWNER, who.seed, who.id); }
/* The whole pairing with the code on screen; resolves true when the TV's last answer came. */
function pairWith(tv, who) {
  var phone = connectTo(tv, who);
  return phone.m1().then(function (m2) { return phone.m3(m2, tv.status().code); }).then(function (m4) {
    who.K = phone.srp.K;
    return phone.m5();
  }).then(function (m6) {
    var key = hkdf(who.K, 'Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', 32);
    var tvSide = tlv8.read(chacha.decrypt(key, new Buffer('PS-Msg06'), m6[5], null));
    who.tvId = String(tvSide[1]);
    who.tvKey = tvSide[3];
    phone.close();
    return true;
  });
}
/* True when the phone verifies with what it kept: same TV id and key, and the TV accepts it. */
function verifies(tv, who) {
  var phone = connectTo(tv, who);
  return phone.verify().then(function (m4) {
    var same = !!who.tvKey && String(phone.tv[1]) === who.tvId && ed25519.verify(who.tvKey, phone.tvSigned, phone.tv[10]);
    phone.close();
    return !!m4 && !m4[7] && same;
  });
}

keepTest('kept: after a restart from the same file the phone verifies with no new code', function (name) {
  var file = path.join(freshDir(), 'state.json');
  var phone = newPhone();
  var first = startService({ option: file });
  var before;
  return pairWith(first, phone).then(function () {
    before = first.status();
    first.stop();
    var again = startService({ option: file });
    return verifies(again, phone).then(function (ok) {
      var s = again.status();
      again.stop();
      check(name, ok && before.keeping === 'kept' && s.keeping === 'kept' && s.pairedPhones === 1 && s.code === null &&
        s.counters.setupStarted === 0, 'verified ' + ok + '; status ' + before.keeping + ' then ' + s.keeping + ', phones ' + s.pairedPhones);
    });
  });
});

keepTest('the variable REMOTE_STATE names the file as the option does', function (name) {
  var file = path.join(freshDir(), 'state.json');
  var phone = newPhone();
  var first = startService({ env: file });
  return pairWith(first, phone).then(function () {
    first.stop();
    var again = startService({ env: file });
    return verifies(again, phone).then(function (ok) {
      again.stop();
      check(name, ok && fs.existsSync(file), 'verified ' + ok + ', file ' + fs.existsSync(file));
    });
  });
});

keepTest('a broken file: a fresh identity, the status says why once, and the next pairing writes a good one', function (name) {
  var bad = ['SECRETWORD{', '{"version":1,"id":"A","seed":"SECRETWORD","phones":[]}', 'null', ''];
  var said = [];
  var good = 0;
  return inTurn(bad.length, function (i) {
    var file = path.join(freshDir(), 'state.json');
    var phone = newPhone();
    fs.writeFileSync(file, bad[i]);
    var tv = startService({ option: file });
    var s = tv.status();
    var seen = JSON.stringify(s);
    said.push(s.keeping + (/SECRETWORD/.test(seen) ? ' and shows content' : '') + (s.errors.length ? ' and errors' : ''));
    return pairWith(tv, phone).then(function () {
      tv.stop();
      var again = startService({ option: file });
      return verifies(again, phone).then(function (ok) { again.stop(); good += ok ? 1 : 0; });
    });
  }).then(function () {
    check(name, good === bad.length && said.every(function (x) { return x === 'memory only: the file is broken'; }),
      said.join(', ') + '; ' + good + ' of ' + bad.length + ' written anew');
  });
});

keepTest('a file that cannot be read or written stops nothing, and the status says why', function (name) {
  var dir = freshDir();
  var phone = newPhone();
  var unreadable = path.join(dir, 'closed');
  fs.writeFileSync(unreadable, 'x');
  fs.chmodSync(unreadable, 0);
  var shut = freshDir();
  fs.chmodSync(shut, 320);
  var said = [];
  var paired = 0;
  return inTurn(4, function (i) {
    var tv = startService({ option: [unreadable, path.join(shut, 'state.json'), path.join(dir, 'no', 'state.json'), dir][i] });
    said.push(tv.status().keeping);
    return pairWith(tv, phone).then(function () {
      return verifies(tv, phone);
    }).then(function (ok) {
      paired += ok ? 1 : 0;
      said.push(tv.status().keeping);
      tv.stop();
    });
  }).then(function () {
    fs.chmodSync(shut, 448);
    var want = ['memory only: cannot read: EACCES', 'kept',
      'memory only: no file yet', 'memory only: cannot write: EACCES',
      'memory only: no file yet', 'memory only: cannot write: ENOENT',
      'memory only: not a regular file', 'memory only: cannot write: EISDIR'];
    check(name, paired === 4 && said.join('|') === want.join('|'), paired + ' of 4 paired; ' + said.join(', '));
  });
});

keepTest('no path given: nothing is written, and the status says so', function (name) {
  var names = ['openSync', 'open', 'writeFileSync', 'writeFile', 'appendFileSync', 'renameSync', 'mkdirSync', 'createWriteStream'];
  var real = names.map(function (n) { return fs[n]; });
  var wrote = [];
  names.forEach(function (n, i) {
    fs[n] = function (a, b) {
      if (!(/^open/.test(n) && /^r/.test(String(b)))) { wrote.push(n); }
      return real[i].apply(fs, arguments);
    };
  });
  function restore() { names.forEach(function (n, i) { fs[n] = real[i]; }); }
  var tv = startService({});
  return pairWith(tv, newPhone()).then(function () {
    restore();
    var s = tv.status();
    tv.stop();
    check(name, wrote.length === 0 && s.keeping === 'memory only: no file given' && s.pairedPhones === 1,
      'writes ' + wrote.length + ', status ' + s.keeping + ', phones ' + s.pairedPhones);
  }, function (e) { restore(); throw e; });
});

keepTest('the file holds only the named fields, mode 600, and no second file stays', function (name) {
  var dir = freshDir();
  var file = path.join(dir, 'state.json');
  var mask = process.umask(0);
  var tv = startService({ option: file });
  return pairWith(tv, newPhone()).then(function () {
    var first = fs.statSync(file).mode & 511;
    process.umask(511);
    return pairWith(tv, newPhone('SECOND')).then(function () {
      process.umask(mask);
      tv.stop();
      var data = JSON.parse(fs.readFileSync(file, 'utf8'));
      var fields = Object.keys(data).sort().join() + ' / ' + data.phones.map(function (p) { return Object.keys(p).sort().join(); }).join(' ');
      var modes = [first, fs.statSync(file).mode & 511];
      check(name, fields === 'id,phones,seed,version / id,publicKey id,publicKey' && modes[0] === 384 && modes[1] === 384 &&
        fs.readdirSync(dir).join() === 'state.json',
        fields + '; modes ' + modes.map(function (m) { return m.toString(8); }).join(' ') + '; in the folder ' + fs.readdirSync(dir).join());
    });
  }).catch(function (e) { process.umask(mask); throw e; });
});

keepTest('at most 8 phones are kept, the oldest forgotten, one that pairs again counted as new', function (name) {
  var file = path.join(freshDir(), 'state.json');
  var phones = times(9, function (i) { return newPhone('PHONE-' + i); });
  var tv = startService({ option: file });
  /* 8 phones, then the first again, then a ninth: the second is the oldest. */
  var turns = [0, 1, 2, 3, 4, 5, 6, 7, 0, 8];
  return inTurn(turns.length, function (i) { skew += 11000; return pairWith(tv, phones[turns[i]]); }).then(function () {
    var count = tv.status().pairedPhones;
    tv.stop();
    var again = startService({ option: file });
    var tvKey = phones[8];
    return inTurn(9, function (i) { skew += 1000; return verifies(again, phones[i]); }).then(function (ok) {
      again.stop();
      var ids = JSON.parse(fs.readFileSync(file, 'utf8')).phones.length;
      check(name, count === 8 && ids === 8 && ok.join() === 'true,false,true,true,true,true,true,true,true',
        count + ' counted, ' + ids + ' in the file, verify ' + ok.join(' '));
    });
  });
});

/* ---- the last round ---- */
/* The program as the app's package holds it, with nothing changed in it: service.js, receiver.js, drivers/, lib/, the page's token and
   config.xml in <package>/res/wgt, as a TV installs them, or in one folder, as they are before the signing. */
function packaged(give) {
  var dir = freshDir();
  var at = dir;
  if (give.installed) {
    ['data', 'res', 'res/wgt'].forEach(function (n) { fs.mkdirSync(path.join(dir, n)); });
    at = path.join(dir, 'res', 'wgt');
  }
  fs.mkdirSync(path.join(at, 'lib'));
  fs.readdirSync(path.join(root, 'lib')).filter(function (n) { return /\.js$/.test(n); }).forEach(function (n) {
    fs.writeFileSync(path.join(at, 'lib', n), fs.readFileSync(path.join(root, 'lib', n)));
  });
  fs.mkdirSync(path.join(at, 'drivers'));
  ['service.js', 'receiver.js', 'drivers/samsung.js'].forEach(function (n) { fs.writeFileSync(path.join(at, n), fs.readFileSync(path.join(root, n))); });
  if (give.token) { fs.writeFileSync(path.join(at, 'lib', 'app-token.txt'), crypto.randomBytes(24).toString('hex')); }
  if (give.config) { fs.writeFileSync(path.join(at, 'config.xml'), '<widget/>'); }
  return { data: path.join(dir, 'data'), at: at, program: path.join(at, 'service.js') };
}
/* Pairs, stops, starts again: where the pairing is, and whether the phone is still known. */
function pairedOverRestart(app) {
  var phone = newPhone();
  var first = startService({}, app.program);
  var s;
  return pairWith(first, phone).then(function () {
    s = first.status();
    first.stop();
    var again = startService({}, app.program);
    return verifies(again, phone).then(function (ok) {
      again.stop();
      return { known: ok, folder: s.folder, keeping: s.keeping };
    });
  });
}
roundTest('the program in the package of the app, no file named: after a restart the same identity, and the phone is still paired', function (name) {
  var app = packaged({ installed: true, token: true, config: true });
  var shut = packaged({ installed: true, token: true, config: true });
  var before = packaged({ token: true, config: true });
  var said = [];
  return pairedOverRestart(app).then(function (r) {
    said.push(r.known, r.folder === app.data, r.keeping, fs.readdirSync(app.data).join());
    fs.chmodSync(shut.data, 320);
    return pairedOverRestart(shut);
  }).then(function (r) {
    fs.chmodSync(shut.data, 448);
    said.push(r.known, r.folder === shut.at, r.keeping, fs.readdirSync(shut.data).join());
    return pairedOverRestart(before);
  }).then(function (r) {
    said.push(r.known, r.folder === before.at, r.keeping);
    check(name, said.join('|') === 'true|true|kept|remote-state.json|true|true|kept||true|true|kept', said.join('|'));
  });
});
roundTest('the program outside a package, no file named: nothing is written, though a data folder is near', function (name) {
  var said = [];
  return inTurn(3, function (i) {
    var app = packaged([{ installed: true, config: true }, { token: true }, { config: true }][i]);
    function all() { return [app.at, path.join(app.at, 'lib')].concat(i === 0 ? app.data : []).map(function (d) { return fs.readdirSync(d).join(); }).join('/'); }
    var before = all();
    return pairedOverRestart(app).then(function (r) { said.push(r.known, r.keeping, all() === before); });
  }).then(function () {
    var one = 'false|memory only: no file given|true';
    check(name, said.join('|') === [one, one, one].join('|'), said.join('|'));
  });
});

roundTest('no folder can be written: memory only, each folder with its reason, and nothing stops', function (name) {
  var shut = freshDir();
  fs.chmodSync(shut, 320);
  var http = path.join(shut, 'no');
  var file = require.resolve(path.join(root, 'receiver.js'));
  delete require.cache[file];
  var tv = startService({ folders: [null, shut, http] });
  var s = tv.status();
  var phone = newPhone();
  return pairWith(tv, phone).then(function () { return verifies(tv, phone); }).then(function (ok) {
    tv.stop();
    fs.chmodSync(shut, 448);
    var reasons = (s.folderTries || []).map(function (f) { return f.reason; }).join();
    check(name, ok && s.folder === null && reasons === 'not found,EACCES,ENOENT' && /^memory only: no folder can be written: /.test(s.keeping),
      'paired ' + ok + '; ' + s.keeping);
  });
});

/* What Apple's own code writes, as a Mac was seen to do. */
var APPLE_NUMBERS = [[127, '307f'], [128, '318000'], [200, '31c800'], [255, '31ff00'], [256, '310001'], [32767, '31ff7f'],
  [32768, '3200800000'], [65535, '32ffff0000'], [65536, '3200000100'], [101875642, '32ba7f1206'],
  [2147483647, '32ffffff7f'], [2147483648, '330000008000000000'], [2532292104, '3308b6ef9600000000'],
  [4294967295, '33ffffffff00000000'], [-1, '07'], [-2, '30fe'], [-200, '3138ff']];
/* What pyatv 0.18.0 writes: unsigned. */
var PYATV_NUMBERS = [[39, '2f'], [40, '3028'], [127, '307f'], [128, '3080'], [200, '30c8'], [255, '30ff'], [256, '310001'],
  [32767, '31ff7f'], [32768, '310080'], [40000, '31409c'], [65407, '317fff'], [65408, '3180ff'], [65535, '31ffff'],
  [65536, '3200000100'], [101875642, '32ba7f1206'], [2147483647, '32ffffff7f'], [2147483648, '3200000080'],
  [2532292104, '3208b6ef96'], [4294934528, '320080ffff'], [4294967168, '3280ffffff'], [4294967295, '32ffffffff'],
  [4294967296, '330000000001000000']];
function hexOf(b) { return b.toString('hex'); }

roundTest('OPACK numbers: written byte for byte as Apple writes them, and read back', function (name) {
  var wrong = APPLE_NUMBERS.filter(function (c) {
    var wrote;
    var read;
    try { wrote = hexOf(opack.pack(c[0])); } catch (e) { wrote = e.message; }
    try { read = opack.unpack(new Buffer(c[1], 'hex')); } catch (e) { read = e.message; }
    return wrote !== c[1] || read !== c[0];
  });
  check(name, wrong.length === 0, wrong.length + ' of ' + APPLE_NUMBERS.length + ' wrong: ' + wrong.map(function (c) { return c[0]; }).join(' '));
});

roundTest('OPACK numbers: each number pyatv writes unsigned comes back to pyatv unchanged', function (name) {
  function unsigned(b) {
    var v = 0;
    var i;
    if (b.length === 1) { return b[0] - 8; }
    for (i = b.length - 1; i >= 1; i -= 1) { v = v * 256 + b[i]; }
    return v;
  }
  var wrong = PYATV_NUMBERS.filter(function (c) { return unsigned(opack.pack(opack.unpack(new Buffer(c[1], 'hex')))) !== c[0]; });
  check(name, wrong.length === 0, wrong.length + ' of ' + PYATV_NUMBERS.length + ' changed: ' + wrong.map(function (c) { return c[0]; }).join(' '));
});

/* A phone past pair-verify: ask(bytes) sends a message and read(n) gives the n next ones, decrypted,
   each with its bytes. */
function verified(w, phone) {
  return phone.verify().then(function () {
    var theirs = phone.tvSigned.slice(0, 32);
    var shared = x25519.x25519(phone.secret, theirs);
    return session(phone, hkdf(shared, '', 'ClientEncrypt-main', 32), hkdf(shared, '', 'ServerEncrypt-main', 32));
  });
}
function counterNonce(n) {
  var b = new Buffer(12);
  b.fill(0);
  b.writeUInt32LE(n, 0);
  return b;
}
function session(phone, toTv, fromTv) {
  var sent = 0;
  var got = 0;
  var s = {};
  s.send = function (message) {
    var body = Buffer.isBuffer(message) ? message : opack.pack(message);
    var head = header(8, body.length + 16);
    phone.raw(Buffer.concat([head, chacha.encrypt(toTv, counterNonce(sent), body, head)]));
    sent += 1;
  };
  /* The messages of the TV so far, after waiting until there are n more or the connection closed, or
     a short while passed. */
  s.read = function (n) {
    var end = realNow() + 3000 + 2 * START_MS;
    return until(function () { return phone.out.length >= n || phone.closed || realNow() > end; }).then(function () {
      return phone.out.splice(0).map(function (f) {
        var plain = chacha.decrypt(fromTv, counterNonce(got), f.slice(4), f.slice(0, 4));
        got += 1;
        return { bytes: plain, m: opack.unpack(plain) };
      });
    });
  };
  return s;
}

roundTest('a request numbered 2532292104 is answered with that number in 8 bytes: _systemInfo, _sessionStart, _tiStart', function (name) {
  var w = world();
  var want = hexOf(Buffer.concat([opack.pack('_x'), new Buffer('3308b6ef9600000000', 'hex')]));
  var names = ['_systemInfo', '_sessionStart', '_tiStart'];
  return verified(w, w.connect()).then(function (s) {
    names.forEach(function (n) {
      /* As the phone writes it: _i, _t 2, _x in Apple's 8 bytes, _c empty. */
      s.send(Buffer.concat([new Buffer([0xe4]), opack.pack('_i'), opack.pack(n), opack.pack('_t'), opack.pack(2), opack.pack('_x'),
        new Buffer('3308b6ef9600000000', 'hex'), opack.pack('_c'), new Buffer([0xe0])]));
    });
    return s.read(3);
  }).then(function (got) {
    var good = got.filter(function (g) { return hexOf(g.bytes).indexOf(want) >= 0; }).length;
    check(name, good === 3, good + ' of 3 answers carry the 8 bytes; ' + got.map(function (g) { return g.m._x; }).join(' '));
  });
});

/* A phone that typed the code and goes on, encrypted, with keys of the pairing secret. */
function pairedOn(w, address) {
  var phone = w.connect(address);
  return phone.m1().then(function (m2) { return phone.m3(m2, w.status.code); }).then(function () {
    return phone.m5();
  }).then(function () { return phone; });
}
function goesOn(phone, K) {
  return session(phone, hkdf(K, '', 'ClientEncrypt-main', 32), hkdf(K, '', 'ServerEncrypt-main', 32));
}
function request(name, x, content) { return { _i: name, _t: 2, _x: x, _c: content || {} }; }

roundTest('after pair-setup the phone goes on encrypted on the same connection and is answered', function (name) {
  var w = world();
  var s;
  return pairedOn(w).then(function (phone) {
    s = goesOn(phone, phone.srp.K);
    s.send(request('_sessionStart', 5));
    return s.read(1).then(function (first) {
      s.send(request('FetchAttentionState', 6));
      return s.read(1).then(function (second) {
        var other = w.connect('192.0.2.66');
        return other.m1().then(function (r) {
          check(name, first.length === 1 && first[0].m._x === 5 && second.length === 1 && second[0].m._c.state === 3 &&
            !phone.closed && w.status.counters.verified === 1 && w.status.counters.wrongCode === 0 && gotCode(r),
            first.length + ' and ' + second.length + ' answers, verified ' + w.status.counters.verified + ', another pairs: ' + shown(r));
        });
      });
    });
  });
});

roundTest('after pair-setup a first frame with other keys closes the connection, and later right keys give nothing', function (name) {
  var w = world();
  return pairedOn(w).then(function (phone) {
    var bad = session(phone, crypto.randomBytes(32), crypto.randomBytes(32));
    bad.send(request('_sessionStart', 5));
    return bad.read(1).then(function (got) {
      check(name, got.length === 0 && phone.closed && w.status.counters.verified === 0 &&
        /after pairing: /.test(w.failures.join()), 'closed ' + phone.closed + ', verified ' + w.status.counters.verified);
    });
  });
});

function told(got) { return got.map(function (g) { return g.m._i + (g.m._t === 1 ? ' ' + JSON.stringify(g.m._c) : ' answer ' + JSON.stringify(g.m._c)); }); }

roundTest('the media state: answered when asked, pushed after TVRCSessionStart and to what is subscribed, commands acknowledged', function (name) {
  var w = world();
  return verified(w, w.connect()).then(function (s) {
    s.send(request('FetchMediaControlStatus', 1));
    s.send(request('TVRCSessionStart', 2));
    s.send(request('MediaControlCommand', 3, { MediaControlCommand: 1 }));
    return s.read(4).then(function (got) {
      check(name, told(got).join(' | ') === 'FetchMediaControlStatus answer {"MediaControlFlags":256} | TVRCSessionStart answer {} | ' +
        'MediaControlStatus {"MediaControlFlags":256} | MediaControlCommand answer {}', told(got).join(' | '));
    });
  });
});

roundTest('_interest pushes the state of each name it registers, at most 16, and nothing for none', function (name) {
  var w = world();
  var all;
  return verified(w, w.connect()).then(function (s) {
    s.send({ _i: '_interest', _t: 1, _x: 1, _c: { _regEvents: ['MediaControlStatus', 'NowPlayingInfo', '_iMC', 'Other'] } });
    return s.read(3).then(function (got) {
      all = told(got).join(' | ');
      s.send({ _i: '_interest', _t: 1, _x: 2, _c: { _deregEvents: ['_iMC'] } });
      s.send({ _i: '_interest', _t: 1, _x: 3, _c: { _regEvents: times(40, function () { return '_iMC'; }) } });
      return s.read(17).then(function (more) {
        return new Promise(function (done) { setTimeout(done, 200); }).then(function () { return s.read(0); }).then(function (rest) {
          check(name, all === 'MediaControlStatus {"MediaControlFlags":256} | NowPlayingInfo {} | _iMC {"_mcF":256}' &&
            more.length + rest.length === 16, all + '; then ' + (more.length + rest.length) + ' for 40 names');
        });
      });
    });
  });
});

roundTest('the log: connections opened and closed with the side, each message with numbers by value, never a text or bytes', function (name) {
  var w = world();
  var phone = w.connect();
  return verified(w, phone).then(function (s) {
    s.send(request('_hidC', 77, { _hBtS: 1, _hidC: 6, word: 'SECRETWORD', raw: new Buffer('SECRETBYTES'), deep: { a: { b: { c: 'SECRETDEEP' } } } }));
    return s.read(1);
  }).then(function () {
    var other = w.connect('192.0.2.66');
    phone.close();
    other.raw(header(3, 70000));
    var log = w.status.trace;
    var all = JSON.stringify(log);
    var sent = log.filter(function (e) { return e.name === '_hidC' && e.dir === 'in'; })[0] || {};
    var back = log.filter(function (e) { return e.name === '_hidC' && e.dir === 'out'; })[0] || {};
    var conns = log.filter(function (e) { return /^connection /.test(e.name); }).map(function (e) {
      return e.name.slice(11) + ' ' + e.conn + (e.by ? ' by ' + e.by : '') + ' ' + e.dir;
    }).join();
    var c = sent.shape && sent.shape._c || {};
    check(name, conns === 'opened 1 in,opened 2 in,closed 1 by the phone in,closed 2 by the TV out' && sent.conn === 1 && sent.shape._x === 77 &&
      c._hidC === 6 && c.word === 'text 10' && c.raw === 'bytes 11' && back.conn === 1 && back.shape._x === 77 &&
      !/SECRET|534543524554/.test(all) && log.every(function (e) { return typeof e.conn === 'number' && (e.dir === 'in' || e.dir === 'out'); }),
      conns + '; ' + JSON.stringify(sent.shape));
  });
});

roundTest('the log of one message is bounded', function (name) {
  var w = world();
  return verified(w, w.connect()).then(function (s) {
    var content = {};
    times(2000, function (i) { content['key' + i] = [i, i, i, i]; });
    s.send(request('_hidC', 1, content));
    return s.read(1);
  }).then(function () {
    var size = JSON.stringify(w.status.trace.filter(function (e) { return e.name === '_hidC' && e.dir === 'in'; })[0]).length;
    check(name, size > 200 && size < 2000, size + ' characters in the log');
  });
});

/* ---- selection and cursor ---- */
/* A field holding the text, and phones with a text session each. */
function field(text) {
  var t = textinput.create({ onText: function () {}, onSubmit: function () {}, changed: function () {} });
  t.setFieldOpen(true, text);
  t.phone = function () {
    var client = { event: function () {} };
    t.message(client, { _i: '_tiStart', _t: 2 });
    return client;
  };
  return t;
}
/* One key press as the iPhone sends it: operations carries what the message holds. */
function press(t, client, operations) {
  var U = bplist.Uid;
  var objects = ['$null', { inputSourceState: 'on' }];
  var top = objects[1];
  function add(v) { objects.push(v); return new U(objects.length - 1); }
  if (operations.assert !== undefined) { top.textToAssert = add(operations.assert); }
  if (operations.range) { top.selectionRangeToAssert = add({ 'NS.rangeval.location': operations.range[0], 'NS.rangeval.length': operations.range[1] }); }
  var key = {};
  if (operations.insert !== undefined) { key.insertionText = add(operations.insert); }
  if (operations.del) { key.deletionCount = operations.del; }
  top.keyboardOutput = add(key);
  t.message(client, { _i: '_tiC', _t: 1, _c: { _tiD: bplist.write({ $top: { textOperations: new U(1) }, $objects: objects }) } });
  return t.state().text;
}

roundTest('a range outside the text is ignored, and one that cuts a surrogate pair', function (name) {
  var got = [[3, 9], [9, 0], [2, 0]].map(function (r, i) {
    var t = field('a\ud83d\ude00b');
    var phone = t.phone();
    press(t, phone, { assert: 'a\ud83d\ude00b', range: r });
    return press(t, phone, { del: 1 });
  });
  var t = field('abc');
  var phone = t.phone();
  press(t, phone, { assert: 'abc', range: [0, 1] });
  var inside = press(t, phone, { del: 1 });
  check(name, inside === 'bc' && got.every(function (x) { return x === 'a\ud83d\ude00'; }), JSON.stringify([inside].concat(got)));
});

roundTest('surrogate pairs and combined characters at the cursor are deleted and typed around whole', function (name) {
  function at(text, range, what) {
    var t = field(text);
    var phone = t.phone();
    press(t, phone, { assert: text, range: range });
    return press(t, phone, what);
  }
  var got = [at('a\ud83d\ude00b', [3, 0], { del: 1 }), at('a\ud83d\ude00b', [1, 0], { insert: '\ud83c\udfac' }),
    at('ae\u0301b', [3, 0], { del: 1 }), at('ae\u0301b', [1, 2], { del: 1 })];
  var want = ['ab', 'a\ud83c\udfac\ud83d\ude00b', 'aeb', 'ab'];
  check(name, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));
});

roundTest('the TV sets the text while something is selected: the selection is gone', function (name) {
  var t = field('from t');
  var phone = t.phone();
  press(t, phone, { assert: 'from t', range: [0, 6] });
  t.setText('new');
  var got = press(t, phone, { del: 1 });
  press(t, phone, { assert: 'ne', range: [0, 1] });
  got += '|' + press(t, phone, { insert: 'o' });
  check(name, got === 'ne|oe', got);
});

roundTest('each phone has its own selection', function (name) {
  var t = field('from t');
  var one = t.phone();
  var two = t.phone();
  press(t, one, { assert: 'from t', range: [0, 4] });
  var got = press(t, two, { del: 1 });
  press(t, two, { assert: 'from ', range: [0, 0] });
  got += '|' + press(t, two, { insert: '>' });
  got += '|' + press(t, one, { del: 1 });
  check(name, got === 'from |>from |>from', got);
});

/* receiver.js with stand-in sockets: the announce's packets are kept, its sends answered at once
   unless silent. */
function onNetwork(prepare, silent, program) {
  var http = require('http');
  var net = require('net');
  var dgram = require('dgram');
  var real = [http.createServer, net.createServer, dgram.createSocket];
  var lan = { packets: [], closed: 0, page: null };
  var listening;
  http.createServer = function (fn) { lan.page = fn; return { on: function () {}, listen: function () {}, close: function () {} }; };
  net.createServer = function () {
    return { _handle: {}, close: function () {}, address: function () { return { port: 49153 }; },
      on: function (event, fn) { if (event === 'listening') { listening = fn; } }, listen: function () { listening(); } };
  };
  dgram.createSocket = function () {
    return { on: function () {}, addMembership: function () {}, setMulticastInterface: function () {}, setMulticastTTL: function () {},
      bind: function (port, a, b) { (typeof a === 'function' ? a : b)(); },
      send: function (buf, from, len, port, address, done) { lan.packets.push(buf.slice(0, len)); if (!silent && done) { done(null); } },
      close: function () { lan.closed += 1; } };
  };
  process.env.REMOTE_TOKEN = 'a';
  process.env.REMOTE_IFACE = '127.0.0.1';
  delete process.env.REMOTE_STATE;
  var file = require.resolve(program || path.join(root, 'receiver.js'));
  delete require.cache[file];
  lan.service = require(file);
  lan.restore = function () {
    http.createServer = real[0];
    net.createServer = real[1];
    dgram.createSocket = real[2];
  };
  if (prepare) { prepare(lan.service); }
  lan.service.onStart();
  return lan;
}
/* The records of one announce packet: [{ name, type, ttl }]. */
function records(buf) {
  function name(at) {
    var parts = [];
    while (buf[at]) {
      parts.push(buf.toString('utf8', at + 1, at + 1 + buf[at]));
      at += 1 + buf[at];
    }
    return { name: parts.join('.'), end: at + 1 };
  }
  var out = [];
  var at = 12;
  var i;
  var n;
  for (i = 0; i < buf.readUInt16BE(6); i += 1) {
    n = name(at);
    out.push({ name: n.name, type: buf.readUInt16BE(n.end), ttl: buf.readUInt32BE(n.end + 4),
      to: buf.readUInt16BE(n.end) === 12 ? name(n.end + 10).name : '' });
    at = n.end + 10 + buf.readUInt16BE(n.end + 8);
  }
  return out;
}
/* The instance names a packet's pointer record gives. */
function pointed(buf) {
  return records(buf).filter(function (r) { return r.type === 12 && r.name === '_companion-link._tcp.local'; })[0].to.split('.')[0];
}

roundTest('the name announced and given at pairing is My TV, and one option changes it', function (name) {
  var plain = onNetwork();
  var named = onNetwork(function (s) { if (s.setName) { s.setName('Living room'); } });
  plain.restore();
  named.restore();
  var got = [pointed(plain.packets[0]), pointed(named.packets[0])];
  plain.service.onExit();
  named.service.onExit();
  check(name, got.join() === 'My TV,Living room', got.join(', '));
});

/* The last two packets, when every record of them has a time to live of 0; else null. */
function goodbye(lan, was) {
  var last = lan.packets.slice(was);
  var zero = last.every(function (p) { return records(p).every(function (r) { return r.ttl === 0; }); });
  return zero ? last.map(pointed).join() : null;
}
function soon(ms) { return new Promise(function (done) { setTimeout(done, ms); }); }

roundTest('stopping says goodbye: two packets with a time to live of 0; the pointer records live 120 s at most', function (name) {
  var lan = onNetwork();
  lan.restore();
  var longest = Math.max.apply(null, records(lan.packets[0]).filter(function (r) { return r.type === 12; }).map(function (r) { return r.ttl; }));
  var was = lan.packets.length;
  lan.service.onExit();
  return soon(50).then(function () {
    check(name, goodbye(lan, was) === 'My TV,My TV' && lan.closed === 1 && longest <= 120,
      'packets ' + (lan.packets.length - was) + ' ' + goodbye(lan, was) + ', closed ' + lan.closed + ', pointer ' + longest + ' s');
  });
});

roundTest('a goodbye that is never sent is not waited for longer than 300 ms', function (name) {
  var lan = onNetwork(null, true);
  lan.restore();
  var t0 = realNow();
  lan.service.onExit();
  var at = null;
  return until(function () { if (lan.closed && at === null) { at = realNow() - t0; } return lan.closed || realNow() - t0 > 3000; }).then(function () {
    check(name, at !== null && at >= 250 && at < 1000, at === null ? 'never closed' : 'closed after ' + at + ' ms');
  });
});

roundTest('SIGTERM says goodbye and then ends the process as the signal does; a new name says goodbye to the old', function (name) {
  var real = process.kill;
  var killed = [];
  var lan = onNetwork();
  var was = lan.packets.length;
  var old;
  var fresh;
  process.kill = function (pid, signal) { killed.push(pid === process.pid ? signal : 'other'); };
  if (lan.service.setName) { lan.service.setName('Living room'); }
  old = goodbye({ packets: lan.packets.slice(was, was + 2) }, 0);
  fresh = lan.packets.length > was + 2 ? pointed(lan.packets[was + 2]) : null;
  /* Only now: the announce under the new name makes its socket when the name changes. */
  lan.restore();
  was = lan.packets.length;
  var heard = process.listeners('SIGTERM').length;
  if (heard) { process.emit('SIGTERM'); }
  return soon(400).then(function () {
    process.kill = real;
    var said = goodbye(lan, was);
    var left = process.listeners('SIGTERM').length;
    lan.service.onExit();
    check(name, old === 'My TV,My TV' && fresh === 'Living room' && said === 'Living room,Living room' &&
      killed.join() === 'SIGTERM' && left === 0, 'old ' + old + ', new ' + fresh + '; on SIGTERM ' + said + ', then ' + killed.join());
  });
});

var LIMIT = setTimeout(function () {
  console.log('FAIL the checks did not finish in time');
  process.exit(1);
}, 900000 + 60 * START_MS);

({ keep: kept, round: round }[process.argv[2]] || cases).reduce(function (p, c) {
  return p.then(function () {
    skew += 700000;
    return c.fn(c.name);
  }).catch(function (e) { check(c.name, false, 'threw: ' + e.message); });
}, Promise.resolve()).then(function () {
  clearTimeout(LIMIT);
  if (fs.existsSync(SCRATCH)) { removeAll(SCRATCH); }
  console.log(count - failures + ' of ' + count + ' hardening checks passed');
  process.exit(failures ? 1 : 0);
});
