/* What the tests share: a fake page that follows docs/page.md over
   HTTP, a scripted phone over a real socket (pair-verify, then encrypted messages), the real
   receiver.js on free ports of 127.0.0.1, and a fake driver. Runs on Node 4.4.3 and 24.
   Nothing here opens 8822, 8823, 49153 or 8002, and nothing is announced on a network. */
var path = require('path');
var fs = require('fs');
var net = require('net');
var http = require('http');
var dgram = require('dgram');
var crypto = require('crypto');
var Module = require('module');

var root = process.env.PAIR_ROOT || path.join(__dirname, '..');
function lib(name) { return require(path.join(root, 'lib', name)); }
var opack = lib('opack.js');
var tlv8 = lib('tlv8.js');
var bplist = lib('bplist.js');
var chacha = lib('chacha20poly1305.js');
var hkdf = lib('hkdf.js').hkdf;
var x25519 = lib('x25519.js');
var ed25519 = lib('ed25519.js');
var state = lib('state.js');

/* No announce: a phone near this computer must not see a false TV. */
dgram.createSocket = function () {
  return { on: function () {}, addMembership: function () {}, setMulticastInterface: function () {}, setMulticastTTL: function () {},
    bind: function (port, a, b) { (typeof a === 'function' ? a : b)(); },
    send: function (buf, from, len, port, address, done) { if (done) { done(null); } }, close: function () {} };
};

/* One process runs many programs, each with its own listeners. */
process.setMaxListeners(100);

var results = { count: 0, failures: 0 };
function check(name, ok, note) {
  results.count += 1;
  if (!ok) { results.failures += 1; }
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (note !== undefined && note !== '' ? ' - ' + note : ''));
}
function now() { var t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; }
function wait(ms) { return new Promise(function (done) { setTimeout(done, ms); }); }
/* Resolves true as soon as test() is, false after ms. */
function until(test, ms) {
  var end = now() + (ms || 5000);
  return new Promise(function (done) {
    (function again() {
      if (test()) { done(true); return; }
      if (now() > end) { done(false); return; }
      setTimeout(again, 5);
    }());
  });
}
/* A free port from the system, never one that another program of this work uses. */
var RESERVED = [8002, 8822, 8823, 49153];
function freePort() {
  return new Promise(function (done, failed) {
    var s = net.createServer();
    s.on('error', failed);
    s.listen(0, '127.0.0.1', function () {
      var p = s.address().port;
      s.close(function () { if (RESERVED.indexOf(p) >= 0) { freePort().then(done, failed); } else { done(p); } });
    });
  });
}

/* ---- the fake page ---- */
function request(port, method, target, body, done, agent) {
  var req = http.request({ host: '127.0.0.1', port: port, method: method, path: target, agent: agent || false,
    headers: body === undefined ? {} : { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) } }, function (res) {
    var parts = [];
    res.on('data', function (d) { parts.push(d); });
    res.on('end', function () { done(null, { status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString('utf8') }); });
  });
  req.on('error', function (e) { done(e, null); });
  req.end(body);
  return req;
}
function ask(port, method, target, body) {
  return new Promise(function (done) { request(port, method, target, body, function (e, r) { done(r || { status: 0, error: e.code }); }); });
}

/* told: what the page posts at start and again when the program restarted. */
function openPage(port, token, told) {
  var page = { events: [], boots: [], boot: '', last: 0, alive: true, polling: true, told: JSON.parse(JSON.stringify(told || {})), errors: 0 };
  var current = null;
  /* As a browser does, the next request goes on the same connection. */
  var agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  page.post = function (fields) {
    Object.keys(fields).forEach(function (k) { if (k !== 'ask') { page.told[k] = fields[k]; } });
    return ask(port, 'POST', '/state?token=' + token, JSON.stringify(fields));
  };
  function poll() {
    if (!page.alive || !page.polling) { return; }
    current = request(port, 'GET', '/events?token=' + token + '&boot=' + page.boot + '&after=' + page.last, undefined, function (e, r) {
      var at = now();
      var said;
      current = null;
      if (!page.alive) { return; }
      if (e || r.status !== 200) { page.errors += 1; setTimeout(poll, 100); return; }
      said = JSON.parse(r.body);
      if (said.boot !== page.boot) {
        page.boot = said.boot;
        page.boots.push(said.boot);
        page.last = said.last;
        page.post(page.told).then(poll);
        return;
      }
      said.events.forEach(function (event) {
        if (event.n <= page.last) { return; }
        event.at = at;
        page.events.push(event);
        if (page.heard) { page.heard(event); }
      });
      page.last = said.last;
      poll();
    }, agent);
  }
  /* The app is killed: its sockets close, it says nothing. */
  page.kill = function () { page.alive = false; if (current) { current.abort(); current = null; } };
  page.pause = function () { page.polling = false; if (current) { var c = current; page.alive = false; c.abort(); page.alive = true; } };
  page.resume = function () { page.polling = true; poll(); };
  page.of = function () {
    var types = Array.prototype.slice.call(arguments);
    return page.events.filter(function (e) { return types.indexOf(e.type) >= 0; });
  };
  poll();
  return page;
}
/* What the page was told to do, in short: right, right~ (glide), ok, HOLD ok, skip 10, subtitles true. */
function acts(page) {
  return page.events.filter(function (e) { return ['lean', 'text', 'submit', 'code', 'tvkeys', 'settings'].indexOf(e.type) < 0; }).map(function (e) {
    if (e.type === 'move') { return e.dir + (e.glide ? '~' : ''); }
    if (e.type === 'press') { return e.name; }
    if (e.type === 'hold') { return 'HOLD ' + e.name; }
    return e.type + ' ' + (e.type === 'skip' ? e.seconds : e.type === 'subtitles' ? e.on : 'UNKNOWN');
  });
}
/* a a a b -> a*3 b */
function short(list) {
  var out = [];
  list.forEach(function (x) {
    var top = out[out.length - 1];
    if (top && top[0] === x) { top[1] += 1; } else { out.push([x, 1]); }
  });
  return out.map(function (o) { return o[0] + (o[1] > 1 ? '*' + o[1] : ''); }).join(' ') || 'nothing';
}

/* ---- a fake driver ---- */
function fakeKeys(first) {
  var fake = { keys: [], times: [], asks: 0, phase: first || 'ready', options: null, stops: 0, broken: null };
  fake.create = function (options) {
    if (fake.broken === 'create') { throw new Error('planted tvkeys'); }
    fake.options = options;
    fake.token = options.loadToken();
    return {
      key: function (name) {
        if (fake.broken) { throw new Error('planted tvkeys'); }
        fake.keys.push(name);
        fake.times.push(now());
        return fake.phase === 'ready';
      },
      ask: function () { fake.asks += 1; fake.enter('asking'); return true; },
      state: function () { return { state: fake.phase, token: fake.token !== '' }; },
      stop: function () { fake.stops += 1; }
    };
  };
  fake.enter = function (phase) { fake.phase = phase; fake.options.changed({ state: phase }); };
  return fake;
}

/* ---- the real receiver.js, freshly loaded; stand-ins for modules of lib by their file name ---- */
var standIns = {};
var realLoad = Module._load;
Module._load = function (name) {
  var file = /^\.\/(?:lib\/)?([a-z]+\.js)$/.exec(name);
  if (file && Object.prototype.hasOwnProperty.call(standIns, file[1])) { return standIns[file[1]]; }
  return realLoad.apply(this, arguments);
};

var folder = path.join(__dirname, '..', 'scratch', 'remote-tests-' + process.pid);
var files = 0;
function newFile() {
  [path.dirname(folder), folder].forEach(function (d) { try { fs.mkdirSync(d); } catch (e) { if (e.code !== 'EEXIST') { throw e; } } });
  files += 1;
  return path.join(folder, 'state-' + files + '.json');
}
function clean() {
  if (!fs.existsSync(folder)) { return; }
  fs.readdirSync(folder).forEach(function (n) { fs.unlinkSync(path.join(folder, n)); });
  fs.rmdirSync(folder);
}

/* give: { keys (a driver; 'real': the Samsung one), file, appPort, appToken, tvPort, noApp, parts: { 'x.js': module } }.
   Resolves when it listens; noApp: the page's side is not waited for. */
function startService(give) {
  return Promise.all([freePort(), freePort(), give.appPort || freePort()]).then(function (ports) {
    var token = crypto.randomBytes(16).toString('hex');
    var tv = { file: give.file || newFile(), phoneSeed: give.phoneSeed || crypto.randomBytes(32), texts: [], port: ports[1], appPort: ports[2],
      appToken: give.appToken === undefined ? crypto.randomBytes(16).toString('hex') : give.appToken };
    var main = require.resolve(path.join(root, 'receiver.js'));
    if (!fs.existsSync(tv.file)) {
      state.write(tv.file, { id: 'TV-ID', seed: crypto.randomBytes(32) }, [{ id: 'PHONE', publicKey: ed25519.publicKey(tv.phoneSeed) }]);
    }
    standIns = {};
    Object.keys(give.parts || {}).forEach(function (k) { standIns[k] = give.parts[k]; });
    process.env.REMOTE_IFACE = '127.0.0.1';
    process.env.REMOTE_TOKEN = token;
    process.env.REMOTE_APP_TOKEN = tv.appToken;
    process.env.REMOTE_STATE = tv.file;
    process.env.REMOTE_HTTP_PORT = String(ports[0]);
    process.env.REMOTE_PORT = String(ports[1]);
    process.env.REMOTE_APP_PORT = String(ports[2]);
    process.env.REMOTE_TV_PORT = String(give.tvPort || 1);
    delete require.cache[main];
    tv.service = require(main);
    tv.service.setDriver(give.keys === 'real' ? require(path.join(root, 'drivers', 'samsung.js')) : give.keys || fakeKeys());
    tv.service.setHandlers({ onText: function (t) { tv.texts.push(t); } });
    tv.service.onStart();
    standIns = {};
    tv.status = function () {
      return ask(ports[0], 'GET', '/status?token=' + token).then(function (r) {
        tv.raw = r.body || '{}';
        return JSON.parse(tv.raw);
      });
    };
    tv.stop = function () { tv.service.onExit(); };
    var end = now() + 20000;
    function listens() {
      return tv.status().then(function (s) {
        if (s.companion && s.companion.listening && (give.noApp || (s.remote && s.remote.link && s.remote.link.listening))) { return tv; }
        if (now() > end) { throw new Error('the service did not listen: ' + JSON.stringify([s.companion, s.remote, s.errors])); }
        return wait(10).then(listens);
      });
    }
    return listens();
  });
}

/* ---- the scripted phone ---- */
function header(type, length) { return new Buffer([type, (length >> 16) & 255, (length >> 8) & 255, length & 255]); }
function nonce(n) {
  var out = new Buffer(12);
  out.fill(0);
  out.writeUInt32LE(n, 0);
  return out;
}
function connectPhone(tv) {
  var socket = net.connect({ host: '127.0.0.1', port: tv.port });
  var phone = { got: [], socket: socket, closed: false };
  var buffer = new Buffer(0);
  var keys = null;
  var sent = 0;
  var received = 0;
  var numbers = 0;
  var waiting = null;
  socket.setNoDelay(true);
  socket.on('error', function () { phone.closed = true; });
  socket.on('close', function () { phone.closed = true; });
  socket.on('data', function (d) {
    var length;
    var head;
    var body;
    var next;
    buffer = Buffer.concat([buffer, d]);
    while (buffer.length >= 4 && buffer.length >= 4 + (length = (buffer[1] << 16) | (buffer[2] << 8) | buffer[3])) {
      head = buffer.slice(0, 4);
      body = buffer.slice(4, 4 + length);
      buffer = buffer.slice(4 + length);
      if (keys) {
        next = opack.unpack(chacha.decrypt(keys.input, nonce(received), body, head));
        received += 1;
        next.at = now();
        phone.got.push(next);
      } else if (waiting) {
        next = waiting;
        waiting = null;
        next(tlv8.read(opack.unpack(body)._pd));
      }
    }
  });
  function pairing(type, pairs) {
    var body = opack.pack({ _pd: tlv8.write(pairs) });
    socket.write(Buffer.concat([header(type, body.length), body]));
    return new Promise(function (done) { waiting = done; });
  }
  phone.raw = function (type, message) {
    var body = opack.pack(message);
    var h = header(8, body.length + 16);
    socket.write(Buffer.concat([h, chacha.encrypt(keys.out, nonce(sent), body, h)]));
    sent += 1;
  };
  phone.startPairing = function () { return pairing(3, [[0, new Buffer([0])], [6, new Buffer([1])]]); };
  phone.verify = function () {
    var secret = crypto.randomBytes(32);
    var mine = x25519.publicKey(secret);
    var shared;
    return pairing(5, [[6, new Buffer([1])], [3, mine]]).then(function (m2) {
      var id = new Buffer('PHONE');
      shared = x25519.x25519(secret, m2[3]);
      return pairing(6, [[6, new Buffer([3])], [5, chacha.encrypt(hkdf(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32),
        new Buffer('PV-Msg03'), tlv8.write([[1, id], [10, ed25519.sign(tv.phoneSeed, Buffer.concat([mine, id, m2[3]]))]]), null)]]);
    }).then(function (m4) {
      keys = { out: hkdf(shared, '', 'ClientEncrypt-main', 32), input: hkdf(shared, '', 'ServerEncrypt-main', 32) };
      phone.verified = !m4[7];
      return phone;
    });
  };
  phone.send = function (name, content, type) { numbers += 1; phone.raw(8, { _i: name, _x: numbers, _t: type || 2, _c: content }); return numbers; };
  phone.touch = function (x, y, phase, ns) { phone.send('_hidT', { _cx: x, _cy: y, _tPh: phase, _tFg: 1, _ns: ns }, 1); };
  phone.button = function (code, down) { phone.send('_hidC', { _hidC: code, _hBtS: down ? 1 : 2 }); };
  phone.press = function (code) { phone.button(code, true); phone.button(code, false); };
  /* Resolves with the answer to a request. */
  phone.ask = function (name, content) {
    var n = phone.send(name, content || {});
    return until(function () { return phone.got.some(function (m) { return m._t === 3 && m._x === n; }); }).then(function () {
      return phone.got.filter(function (m) { return m._t === 3 && m._x === n; })[0];
    });
  };
  phone.events = function (name) { return phone.got.filter(function (m) { return m._t === 1 && m._i === name; }); };
  phone.close = function () { socket.destroy(); };
  return phone;
}
function newPhone(tv) { return connectPhone(tv).verify(); }

/* A keyboard message as test-input.js makes it: inserted text at the end, one message per press. */
function typed(insert, more) {
  var U = bplist.Uid;
  var output = { insertionText: insert };
  var ops = { inputSourceState: new U(2), keyboardOutput: new U(3) };
  var objects = ['$null', ops, 1, {}];
  Object.keys(more || {}).forEach(function (k) { output[k] = more[k]; });
  Object.keys(output).forEach(function (k) { objects[3][k] = new U(objects.length); objects.push(String(output[k])); });
  return bplist.write({ $top: { textOperations: new U(1) }, $objects: objects });
}

/* What an archive of nowplaying.js says: { title, position, state }; what a field archive says: text. */
function archived(data) {
  var a;
  try { a = bplist.parse(data); } catch (e) { return {}; }
  function get(p) { var v; try { v = bplist.archiveProperty(a, p); } catch (e) { v = null; } return v; }
  return { state: get(['root', 'playbackState']), title: get(['root', 'metadata', 'title']), position: get(['root', 'metadata', 'timeOffset']),
    captions: get(['root', 'captionsEnabled']), text: get(['documentState', 'docSt', 'contextBeforeInput']) };
}

/* A finger that goes to the right again and again, made up: rows of [ms, x, y, phase, fingers, ns]. */
function gestures(n) {
  var rows = [];
  var i;
  var k;
  for (i = 0; i < n; i += 1) {
    for (k = 0; k <= 40; k += 1) {
      rows.push([i * 1500 + k * 15, 100 + 18 * k, 500, k === 0 ? 1 : k === 40 ? 4 : 2, 1, 1e12 + (i * 1500 + k * 15) * 1e6]);
    }
  }
  return rows;
}
/* The rows at their times. One timer at a time: with one for each row, two rows 1 ms apart can swap. */
function play(phone, rows) {
  var start = now();
  return new Promise(function (done) {
    var i = 0;
    (function next() {
      while (i < rows.length && now() >= start + rows[i][0]) { phone.touch(rows[i][1], rows[i][2], rows[i][3], rows[i][5]); i += 1; }
      if (i === rows.length) { done(); return; }
      setTimeout(next, Math.max(1, start + rows[i][0] - now()));
    }());
  }).then(function () { return wait(1500); });
}

/* The tests, one after the other; a test that throws or takes over 100 s is a failure. */
function run(tests, name) {
  var only = process.argv[2];
  return tests.filter(function (t) { return !only || t.name.indexOf(only) >= 0; }).reduce(function (p, t) {
    return p.then(function () {
      var timer;
      return Promise.race([Promise.resolve().then(function () { return t.fn(t.name); }), new Promise(function (done, failed) {
        timer = setTimeout(function () { failed(new Error('took over 100 s')); }, 100000);
      })]).catch(function (e) { check(t.name, false, 'threw: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' ') : e)); })
        .then(function () { clearTimeout(timer); });
    });
  }, Promise.resolve()).then(function () {
    clean();
    console.log(results.count - results.failures + ' of ' + results.count + ' ' + name + ' checks passed on Node ' + process.version);
    process.exit(results.failures ? 1 : 0);
  });
}

module.exports = { root: root, lib: lib, check: check, now: now, wait: wait, until: until, freePort: freePort, ask: ask, openPage: openPage,
  acts: acts, short: short, fakeKeys: fakeKeys, startService: startService, connectPhone: connectPhone, newPhone: newPhone, newFile: newFile,
  typed: typed, archived: archived, gestures: gestures, play: play, run: run };
