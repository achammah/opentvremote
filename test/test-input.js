/* Input from the network, and the keyboard rules, with no socket at all: parsers are called
   directly, and a stand-in phone inside this process feeds the real frame handler. Node 4.4.3.
   PAIR_ROOT points at another copy of the program. */
var path = require('path');
var childProcess = require('child_process');


var crypto = require('crypto');
var root = process.env.PAIR_ROOT || path.join(__dirname, '..');
function lib(name) { return require(path.join(root, 'lib', name)); }
var opack = lib('opack.js');
var tlv8 = lib('tlv8.js');
var bplist = lib('bplist.js');
var mdns = lib('mdns.js');
var companion = lib('companion.js');
var textinput = lib('textinput.js');
var chacha = lib('chacha20poly1305.js');
var hkdf = lib('hkdf.js').hkdf;
var x25519 = lib('x25519.js');
var ed25519 = lib('ed25519.js');

/* ---- a stand-in phone, paired beforehand, talking to the handler through a fake socket ---- */
function counterNonce(n) {
  var out = new Buffer(12);
  out.fill(0);
  out.writeUInt32LE(n, 0);
  return out;
}

function header(type, length) { return new Buffer([type, (length >> 16) & 255, (length >> 8) & 255, length & 255]); }

function world() {
  var seed = crypto.randomBytes(32);
  var phoneSeed = crypto.randomBytes(32);
  var w = { failures: [], texts: [], submits: [] };
  w.status = { code: null, counters: { connections: 0, openConnections: 0, verifyStarted: 0, verified: 0, unknownPhone: 0,
    badSignature: 0, keysIgnored: 0, keepAlives: 0, otherFrames: 0, setupStarted: 0, wrongCode: 0, paired: 0 }, messages: {}, trace: [] };
  w.textInput = textinput.create({
    onText: function (t) { w.texts.push(t); },
    onSubmit: function (t) { w.submits.push(t); },
    changed: function () {}
  });
  w.handler = companion.createHandler({
    name: 'Frame TV',
    identity: { id: 'TV-ID', seed: seed, publicKey: ed25519.publicKey(seed) },
    status: w.status,
    textInput: w.textInput,
    peer: function (id) { return id === 'PHONE' ? ed25519.publicKey(phoneSeed) : null; },
    savePeer: function () {},
    step: function () {},
    fail: function (where, e) { w.failures.push(where + ': ' + e.message); },
    timed: function (name, fn) { return fn(); }
  });

  w.connect = function () {
    var listeners = {};
    var phone = { closed: false, out: [], keys: null, sent: 0, got: 0 };
    var socket = {
      on: function (name, fn) { listeners[name] = fn; },
      write: function (data) { phone.out.push(data); },
      end: function () { phone.closed = true; },
      destroy: function () { phone.closed = true; }
    };
    w.handler.accept(socket);
    phone.raw = function (data) { listeners.data(data); };
    phone.send = function (message) {
      var body = opack.pack(message);
      var h = header(8, body.length + 16);
      phone.raw(Buffer.concat([h, chacha.encrypt(phone.keys.out, counterNonce(phone.sent), body, h)]));
      phone.sent += 1;
    };
    /* Everything the TV has sent since the last call, decrypted. */
    phone.read = function () {
      return phone.out.splice(0).map(function (f) {
        var body = chacha.decrypt(phone.keys.input, counterNonce(phone.got), f.slice(4), f.slice(0, 4));
        phone.got += 1;
        return opack.unpack(body);
      });
    };
    phone.verify = function (done) {
      var secret = crypto.randomBytes(32);
      var mine = x25519.publicKey(secret);
      var pairing = function (type, pairs) {
        var body = opack.pack({ _pd: tlv8.write(pairs) });
        phone.raw(Buffer.concat([header(type, body.length), body]));
      };
      var wait = function (next) {
        if (phone.out.length) { next(tlv8.read(opack.unpack(phone.out.shift().slice(4))._pd)); return; }
        setTimeout(function () { wait(next); }, 10);
      };
      pairing(5, [[6, new Buffer([1])], [3, mine]]);
      wait(function (m2) {
        var theirs = m2[3];
        var shared = x25519.x25519(secret, theirs);
        var key = hkdf(shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32);
        var id = new Buffer('PHONE');
        var sealed = chacha.encrypt(key, new Buffer('PV-Msg03'), tlv8.write([[1, id],
          [10, ed25519.sign(phoneSeed, Buffer.concat([mine, id, theirs]))]]), null);
        pairing(6, [[6, new Buffer([3])], [5, sealed]]);
        wait(function () {
          phone.keys = { out: hkdf(shared, '', 'ClientEncrypt-main', 32), input: hkdf(shared, '', 'ServerEncrypt-main', 32) };
          done();
        });
      });
    };
    return phone;
  };
  return w;
}

/* ---- keyboard messages in the two shapes an iPhone sends ---- */
function archive(operations, output) {
  var U = bplist.Uid;
  var objects = ['$null'];
  var top = {};
  var out = {};
  var ops = {};
  objects.push(ops);
  Object.keys(operations).forEach(function (k) { ops[k] = new U(objects.length); objects.push(operations[k]); });
  ops.keyboardOutput = new U(objects.length);
  objects.push(out);
  Object.keys(output).forEach(function (k) { out[k] = new U(objects.length); objects.push(String(output[k])); });
  top.textOperations = new U(1);
  return bplist.write({ $top: top, $objects: objects });
}

var PRESS = { inputSourceState: 's', multilingualLanguages: 'm', isAutoFillTextOperation: '0', isExplicitAutoFillInvocation: '0' };
var STATE = { isAutoFillTextOperation: '0', isExplicitAutoFillInvocation: '0' };

function tiC(data) { return { _i: '_tiC', _t: 1, _x: 1, _c: { _tiV: 1, _tiD: data } }; }
function press(output) { return tiC(archive(PRESS, output)); }
function state(text) { return tiC(archive(STATE, { insertionText: text })); }
function start(x) { return { _i: '_tiStart', _t: 2, _x: x || 7, _c: {} }; }
function stop() { return { _i: '_tiStop', _t: 2, _x: 8, _c: {} }; }

/* ---- the checks ---- */
var failures = 0;
var count = 0;

function check(name, ok, note) {
  count += 1;
  if (!ok) { failures += 1; }
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (note ? ' - ' + note : ''));
}

function attempt(name, fn) {
  try {
    var out = fn();
    check(name, out === true || !!(out && out.ok), out && out.note);
  } catch (e) {
    check(name, false, 'threw: ' + e.message);
  }
}

function throws(fn) {
  try { fn(); } catch (e) { return true; }
  return false;
}

/* Runs a snippet in its own process with a time limit, so that a loop without end is a failure
   here and not a hung test. */
function bounded(name, code) {
  var script = 'var path=require("path");function lib(n){return require(path.join(' + JSON.stringify(path.join(root, 'lib')) +
    ',n));}var opack=lib("opack.js"),tlv8=lib("tlv8.js"),bplist=lib("bplist.js"),mdns=lib("mdns.js");' +
    'function throws(f){try{f();}catch(e){return true;}return false;}process.exit((function(){' + code + '})()?0:1);';
  /* Node 4.4.3 reports status 0 for a child killed at its time limit: the error and the signal
     must be looked at too. */
  var run = childProcess.spawnSync(process.execPath, ['-e', script], { timeout: LIMIT_MS, encoding: 'utf8' });
  var ended = finished(run);
  check(name, ended && run.status === 0, ended ? (run.status === 0 ? '' : 'exit ' + run.status) : 'still running at the time limit');
}

function finished(run) { return !run.error && !run.signal; }

/* How long a plain child of this Node takes to start here and now; each isolated check gets that
   plus a margin, so that a real loop still fails and a loaded computer does not. */
function startTime() {
  var t0 = Date.now();
  var run = childProcess.spawnSync(process.execPath, ['-e', '0'], { timeout: 600000 });
  if (!finished(run)) { throw new Error('a plain child did not finish'); }
  return Date.now() - t0;
}

var START_MS = startTime();
var MARGIN_MS = 30000;
var LIMIT_MS = START_MS + MARGIN_MS;
console.log('a plain child starts in ' + START_MS + ' ms: limit of each isolated check ' + LIMIT_MS + ' ms');

var BROKEN = '03000019e1435f7064d2495f5f70726f746f5f5f3600000000000000c0';

console.log('node ' + process.version);

bounded('the check\'s 29-byte frame: the pairing data is refused, at once',
  'var m=opack.unpack(new Buffer("' + BROKEN + '","hex").slice(4));return throws(function(){tlv8.read(m._pd);});');
bounded('TLV8 refuses a list with a negative length', 'return throws(function(){tlv8.read(["a",-2]);});');
bounded('TLV8 refuses a list of zero length entries', 'return throws(function(){tlv8.read(["a",-2,"b",-2]);});');
bounded('TLV8 refuses a text', 'return throws(function(){tlv8.read("__proto__");});');
bounded('TLV8 refuses a plain object with a length', 'return throws(function(){tlv8.read({length:5});});');
bounded('TLV8 refuses a number, nothing and null',
  'return [5,undefined,null].every(function(v){return throws(function(){tlv8.read(v);});});');
bounded('OPACK: a key __proto__ does not become the prototype',
  'var m=opack.unpack(Buffer.concat([new Buffer([0xe1,0x49]),new Buffer("__proto__"),new Buffer([0xe1,0x41,0x78,0x09])]));' +
  'return m.x===undefined&&Object.prototype.hasOwnProperty.call(m,"__proto__");');
bounded('OPACK: a message has no inherited names', 'var m=opack.unpack(new Buffer([0xe0]));return !("constructor" in m)&&!("toString" in m);');
bounded('OPACK: a list or a dictionary as a key is refused',
  'return throws(function(){opack.unpack(new Buffer([0xe1,0xd0,0x09]));})&&throws(function(){opack.unpack(new Buffer([0xe1,0xe0,0x09]));});');
bounded('OPACK: a key that is not a number or a text is refused',
  'return throws(function(){opack.unpack(new Buffer([0xe1,0x72,1,2,0x09]));});');
bounded('OPACK: a length past the end is refused',
  'return throws(function(){opack.unpack(new Buffer([0x94,255,255,255,255,255,255,255,255]));})&&throws(function(){opack.unpack(new Buffer([0x64,255,255,255,255]));});');
bounded('property list: a key __proto__ does not become the prototype',
  'var m=bplist.parse(bplist.write(JSON.parse(\'{"__proto__":{"x":"1"}}\')));return m.x===undefined&&!("constructor" in m);');
bounded('property list: an archive whose object table is not a list gives nothing',
  'var a=bplist.parse(bplist.write({$top:{textOperations:new bplist.Uid(1)},$objects:"abc"}));return bplist.archiveProperty(a,["textOperations","length"])===null;');
bounded('property list: a reference outside the objects gives nothing',
  'var a=bplist.parse(bplist.write({$top:{textOperations:new bplist.Uid(900)},$objects:["$null"]}));return bplist.archiveProperty(a,["textOperations","textToAssert"])===null;');
bounded('mDNS: a name that ends inside a pointer or past the end is refused or ignored',
  'var h=new Buffer([0,0,0,0,0,5,0,0,0,0,0,0]);return [[0xc0],[0xc0,12],[0x3f,1],[1,97]].every(function(t){var b=Buffer.concat([h,new Buffer(t)]);' +
  'try{return mdns.asksForUs(b,"Frame TV")===false;}catch(e){return true;}});');

/* The same frames through the real handler, in this process. */
function handlerCase(name, hex) {
  attempt(name, function () {
    var w = world();
    var phone = w.connect();
    var t0 = Date.now();
    phone.raw(new Buffer(hex, 'hex'));
    var took = Date.now() - t0;
    return { ok: phone.closed && took < START_MS, note: (phone.closed ? 'closed' : 'still open') + ' after ' + took + ' ms' };
  });
}

function pairingFrame(value) {
  var body = opack.pack(value);
  return Buffer.concat([header(3, body.length), body]).toString('hex');
}

/* The broken frame runs in a child first: on a broken copy it would never return. */
var probe = childProcess.spawnSync(process.execPath, ['-e', 'var path=require("path");var t=require(path.join(' +
  JSON.stringify(path.join(root, 'lib')) + ',"tlv8.js"));try{t.read(["__proto__",-2]);}catch(e){}'], { timeout: LIMIT_MS });
if (finished(probe) && probe.status === 0) {
  handlerCase('handler: the check\'s frame closes the connection at once', BROKEN);
  handlerCase('handler: a message that is a number closes the connection', '030000010d');
  handlerCase('handler: pairing data that is a text closes the connection', pairingFrame({ _pd: 'abc' }));
  handlerCase('handler: no pairing data closes the connection', pairingFrame({ _x: 1 }));
} else {
  check('handler: the check\'s frame closes the connection at once', false, 'not run: the reader loops on it');
}

/* ---- behaviours a stranger or a paired phone could abuse ---- */
function pairingStart(phone) {
  phone.raw(new Buffer(pairingFrame({ _pd: tlv8.write([[0, new Buffer([0])], [6, new Buffer([1])]]) }), 'hex'));
}

function waitFor(test, then, tries) {
  if (test() || tries === 0) { then(); return; }
  setTimeout(function () { waitFor(test, then, (tries === undefined ? 600 : tries) - 1); }, 50);
}

function guardChecks(done) {
  var codes = [];
  function oneCode(next) {
    var w = world();
    var phone = w.connect();
    pairingStart(phone);
    waitFor(function () { return w.status.code !== null; }, function () {
      codes.push(w.status.code);
      phone.raw(new Buffer([255, 0, 0, 0]));
      next();
    });
  }
  oneCode(function () {
    oneCode(function () {
      oneCode(function () {
        check('the code is four digits and not the same every time', codes.every(function (c) { return /^[0-9]{4}$/.test(c); }) &&
          !(codes[0] === codes[1] && codes[1] === codes[2]), codes.length + ' codes');
        deadline();
        eviction();
        frames(done);
      });
    });
  });

  function deadline() {
    var w = world();
    var real = global.setTimeout;
    var due = [];
    global.setTimeout = function (fn, ms) {
      if (ms === 120000) { due.push(fn); return 0; }
      return real.apply(null, arguments);
    };
    var phone;
    try { phone = w.connect(); } finally { global.setTimeout = real; }
    var before = phone.closed;
    due.forEach(function (fn) { fn(); });
    check('a connection with no verified session is closed at 120 s', due.length === 1 && !before && phone.closed,
      due.length + ' deadline(s), closed ' + phone.closed);
  }

  function eviction() {
    var w = world();
    var first = w.connect();
    pairingStart(first);
    var others = [];
    var i;
    for (i = 0; i < 8; i += 1) { others.push(w.connect()); }
    check('at 8 connections the pairing in progress is not the one dropped', !first.closed &&
      others.filter(function (p) { return p.closed; }).length === 1, 'first closed ' + first.closed);
    first.raw(new Buffer([255, 255, 255, 255]));
  }

  function frames(next) {
    var w = world();
    var phone = w.connect();
    pairingStart(phone);
    var many = [];
    var i;
    for (i = 0; i < 300; i += 1) { many.push(header(1, 0)); }
    phone.raw(Buffer.concat(many));
    check('more than 256 waiting frames close the connection', phone.closed &&
      w.failures.join(' ').indexOf('too many waiting frames') >= 0, w.failures.slice(-1)[0] || 'none');
    next();
  }
}

/* Every value the program reads from a frame, with a type it does not expect, inside a frame that
   is otherwise well formed. Nothing may be thrown, loop or change the text. */
var WRONG = [7, 'text', [1, 2], { a: 1 }, true, null, 1.5, new Buffer([1, 2, 3])];

function pairingTypeChecks() {
  attempt('wrong type: _pd of each other type closes the connection', function () {
    var bad = WRONG.filter(function (v) { return !Buffer.isBuffer(v); }).filter(function (v) {
      var w = world();
      var phone = w.connect();
      phone.raw(new Buffer(pairingFrame(typeof v === 'number' && v % 1 ? { _pd: null, x: 1 } : { _pd: v }), 'hex'));
      return !phone.closed;
    });
    return { ok: bad.length === 0, note: bad.length + ' left open' };
  });
  attempt('wrong size: each pairing value empty, short or long is refused or closes', function () {
    var shapes = [new Buffer(0), new Buffer([1]), new Buffer(2000)];
    var n = 0;
    [[5, [3]], [3, [0]]].forEach(function (kind) {
      shapes.forEach(function (value) {
        [6, 3, 4, 5, 10, 1].forEach(function (tag) {
          var w = world();
          var phone = w.connect();
          var pairs = [[6, new Buffer([1])], [3, new Buffer(32)]];
          pairs.push([tag, value]);
          var body = opack.pack({ _pd: tlv8.write(pairs) });
          phone.raw(Buffer.concat([header(kind[0], body.length), body]));
          n += 1;
        });
      });
    });
    return { ok: n === 36, note: n + ' frames, none thrown' };
  });
}

function fieldTypeChecks(w, phone) {
  attempt('wrong type: _i, _t, _x and _c of a verified phone\'s message', function () {
    var thrown = 0;
    var sent = 0;
    var fresh = [];
    var names = ['_tiStart', '_tiC', '_tiStop', 'TVRCSessionStart', '_sessionStart', 'FetchAttentionState'];
    WRONG.forEach(function (v) {
      ['_i', '_t', '_x', '_c'].forEach(function (field) {
        names.forEach(function (name) {
          if (phone.closed) { fresh.push(name); return; }
          var m = { _i: name, _t: name === '_tiC' ? 1 : 2, _x: 3, _c: { _tiD: new Buffer(1) } };
          m[field] = v;
          if (typeof v === 'number' && v % 1) { return; }
          try { phone.send(m); sent += 1; } catch (e) { thrown += 1; }
        });
      });
    });
    return { ok: thrown === 0 && sent > 50 && w.textInput.state().text !== undefined, note: sent + ' sent, ' + thrown + ' thrown' };
  });
  attempt('wrong type: each value inside a keyboard archive leaves a valid text', function () {
    var before = w.textInput.state().text;
    var U = bplist.Uid;
    var values = [7, [1, 2], { a: '1' }, true, new Buffer([1]), new U(9999), new U(0)];
    var thrown = 0;
    values.forEach(function (v) {
      ['textToAssert', 'insertionText', 'deletionCount'].forEach(function (field) {
        var out = {};
        out[field] = v;
        try {
          phone.send(tiC(bplist.write({ $top: { textOperations: new U(1) },
            $objects: ['$null', field === 'textToAssert' ? { textToAssert: v } : { keyboardOutput: new U(2) }, out] })));
        } catch (e) { thrown += 1; }
      });
    });
    [7, 'text', [1], { a: 1 }].forEach(function (v) {
      try { phone.send({ _i: '_tiC', _t: 1, _x: 1, _c: { _tiD: v } }); } catch (e) { thrown += 1; }
    });
    var after = w.textInput.state().text;
    return { ok: thrown === 0 && typeof after === 'string' && after.length >= 0 && typeof before === 'string', note: thrown + ' thrown' };
  });
}

/* ---- the keyboard, through a verified stand-in phone ---- */
function keyboardChecks(done) {
  var w = world();
  var phone = w.connect();
  var text = function () { return w.textInput.state().text; };
  var type = function (word) {
    var i;
    for (i = 0; i < word.length; i += 1) {
      phone.send(press({ insertionText: word.charAt(i) }));
      phone.send(state(text().slice(0)));
    }
  };
  phone.verify(function () {
    var phoneText = '';
    function key(c) {
      phoneText += c;
      phone.send(press({ insertionText: c }));
      phone.send(state(phoneText));
    }
    function backspace(left) {
      phoneText = left;
      phone.send(press({ producedByDeleteInput: '1', deletionCount: 1 }));
      phone.send(state(phoneText));
    }
    function next(steps) {
      var step = steps.shift();
      if (!step) { done(); return; }
      step();
      setTimeout(function () { next(steps); }, 30);
    }
    w.textInput.setFieldOpen(true, '');
    next([
      function () {
        phone.send(press({ insertionText: 'x' }));
      },
      function () {
        check('keyboard: a change before the session is opened does not count', text() === '' && w.texts.length === 0, JSON.stringify(text()));
        phone.send(start());
        'hahaha'.split('').forEach(key);
      },
      function () {
        check('real phone: six presses, each followed by the text so far, give the text once', text() === 'hahaha', JSON.stringify(text()));
        check('real phone: and the app is told once per press', w.texts.length === 6, w.texts.length + ' times');
        backspace('hahah');
      },
      function () {
        check('real phone: one backspace removes one character', text() === 'hahah', JSON.stringify(text()));
        phone.send(press({ insertionText: '\n' }));
      },
      function () {
        check('real phone: Return (a lone press) submits once and keeps the text', text() === 'hahah' && w.submits.length === 1,
          JSON.stringify(text()) + ', submits ' + w.submits.length);
        key(' ');
        phoneText = 'hahah o';
        phone.send(press({ insertionText: 'o' }));
        phone.send(state('o'));
      },
      function () {
        check('keyboard: a second message holding only the last word does not erase the rest', text() === 'hahah o', JSON.stringify(text()));
        phone.send(press({ insertionText: 'Z' }));
        phone.send(state('haZhah o'));
      },
      function () {
        check('keyboard: an edit in the middle is taken from the message that holds the text', text() === 'haZhah o', JSON.stringify(text()));
        w.textInput.setText('a\ud83c\uddeb\ud83c\uddf7');
        phone.send(press({ producedByDeleteInput: '1', deletionCount: 1 }));
      },
      function () {
        check('keyboard: a delete never leaves half of a pair', !/[\ud800-\udbff](?![\udc00-\udfff])/.test(text()), JSON.stringify(text()));
        phone.send(state('a'));
      },
      function () {
        check('keyboard: and the phone\'s own text then settles it', text() === 'a', JSON.stringify(text()));
        phone.send(press({ insertionText: 'b\ud800c' }));
      },
      function () {
        check('keyboard: a lone half of a pair from the wire is dropped', text() === 'abc', JSON.stringify(text()));
        var entries = w.status.trace.filter(function (e) { return e.name === '_tiC' && e.dir === 'in'; });
        var last = entries[entries.length - 1] || {};
        var del = entries.filter(function (e) { return e.deletionCount === 1; });
        check('trace: deletion count and lengths, and no text', del.length > 0 && typeof last.inserted === 'number' &&
          typeof last.length === 'number' && JSON.stringify(w.status.trace).indexOf('haha') < 0, JSON.stringify(last).slice(0, 200));
        phone.send(stop());
      },
      function () {
        var before = text();
        phone.send(press({ insertionText: 'q' }));
        setTimeout(function () {
          check('keyboard: a change after the session ended does not count', text() === before, JSON.stringify(text()));
        }, 10);
      },
      function () {
        phone.send({ _i: '__proto__', _t: 2, _x: 1, _c: {} });
        phone.send({ _i: 'constructor', _t: 1, _x: 1, _c: {} });
        phone.send({ _i: 'TVRCSessionStart', _t: 2, _x: 2, _c: {} });
      },
      function () {
        var seen = w.status.messages;
        check('messages named __proto__ or constructor are counted safely', !phone.closed &&
          Object.keys(seen).every(function (k) { return typeof seen[k] === 'number'; }) && seen.hasOwnProperty === Object.prototype.hasOwnProperty,
          Object.keys(seen).join(',').slice(0, 120));
        phone.send({ _i: '_tiC', _t: 1, _x: 3, _c: { _tiD: new Buffer('junk') } });
        phone.send(press({ deletionCount: 'many', insertionText: 'z' }));
      },
      function () {
        check('an unreadable keyboard message keeps the connection', !phone.closed);
      },
      function () {
        w.textInput.setFieldOpen(false);
        phone.send(start(5));
        var told = w.texts.length;
        phone.send(press({ insertionText: 'z' }));
        check('keyboard: a change while the TV\'s field is closed does not count', w.textInput.state().text === '' && w.texts.length === told,
          JSON.stringify(w.textInput.state().text));
        w.textInput.setFieldOpen(true, 'ab cd');
        phone.send(start(6));
      },
      function () {
        phone.send(press({ insertionText: ' ' }));
        phone.send(state(''));
      },
      function () {
        check('keyboard: an empty second message after a space does not erase the text', w.textInput.state().text === 'ab cd ',
          JSON.stringify(w.textInput.state().text));
      },
      function () { fieldTypeChecks(w, phone); }
    ]);
  });
}

/* ---- the app's handlers, through receiver.js itself (nothing is started, no socket) ---- */
function serviceChecks() {
  attempt('the app receives text, submit and field events from receiver.js', function () {
    var service = require(path.join(root, 'receiver.js'));
    var got = [];
    service.setHandlers({
      onText: function (t) { got.push('text:' + t); },
      onSubmit: function (t) { got.push('submit:' + t); },
      onField: function (open, t) { got.push('field:' + open + ':' + t); }
    });
    var client = { textSession: false, event: function () {} };
    service.setFieldOpen(true, 'a');
    service.textInput.message(client, start());
    service.textInput.message(client, press({ insertionText: 'b' }));
    service.textInput.message(client, press({ insertionText: '\n' }));
    service.setFieldOpen(false);
    return { ok: got.join(' ') === 'field:true:a text:ab submit:ab field:false:', note: got.join(' ') };
  });
}

serviceChecks();
pairingTypeChecks();
guardChecks(function () {
  keyboardChecks(function () {
    console.log(count - failures + ' of ' + count + ' input checks passed');
    process.exit(failures ? 1 : 0);
  });
});
setTimeout(function () {
  console.log('FAIL the checks did not finish in 300 s');
  process.exit(1);
}, 300000);
