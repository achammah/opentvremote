/* The driver for Samsung TVs (Tizen). Sends remote keys to the TV's own remote interface (TLS, port 8002, a WebSocket). Plain ES5 for
   Node 4.4.3, Node built-ins only.

   The TV queues every request it has to ask the owner about, and a request that hangs up stays in
   that queue, so this module is sparing: nothing is asked until ask() is called, one connection at
   most, one request waits up to 5 minutes and is never doubled, and after a refusal, a silence or a
   hang-up nothing new is asked before the next ask(). With a token it reconnects by itself.
   One exception, with several addresses: one that ends a request of ask() within 2 s without any event
   has asked nobody, as far as is known, so the next address is tried; when none of them does better,
   once more 3 s later. A start with a kept token goes over the addresses in the same way, once.
   state().why tells how far each address got, never the address itself.

   What the TV does on a refusal was read in the MIT project vb3/atvr4samsung (the event
   ms.channel.unauthorized, the token in data.token of ms.channel.connect); the code is our own. */
var tls = require('tls');
var crypto = require('crypto');

var CODES = {
  home: 'KEY_HOME', left: 'KEY_LEFT', right: 'KEY_RIGHT', up: 'KEY_UP', down: 'KEY_DOWN', ok: 'KEY_ENTER',
  back: 'KEY_RETURN', volup: 'KEY_VOLUP', voldown: 'KEY_VOLDOWN', mute: 'KEY_MUTE', playpause: 'KEY_PLAY'
};
var MOVES = { KEY_LEFT: true, KEY_RIGHT: true, KEY_UP: true, KEY_DOWN: true };

var CONNECT_MS = 10000;          /* to reach the TV, before anything is sent */
var WAIT_MS = 300000;            /* one request, waiting for the TV's answer */
var QUICK_MS = 2000;             /* a request ended under this, with no event: the next address is tried */
var ROUND_MS = 3000;             /* then all addresses once more, this much later */
var WHY_MOST = 8;
var QUESTION_GAP_MS = 60000;     /* at least this between two questions */
var PAUSE_FIRST_MS = 2000;
var PAUSE_MOST_MS = 300000;
var SILENT_TOKEN_MOST = 1;       /* silent token attempts in a row; then it waits for ask() */
var HUNG_TOKEN_MOST = 3;         /* sent token attempts hung up on, in a row; then the same */
var CAUSE_MS = 1000;             /* a key this shortly before ask() is the one that caused it */
var HELD_MS = 60000;             /* and it is sent only if the permission comes within this */
var KEYS_PER_SECOND = 15;
var HEAD_MOST = 8192;
var FRAME_MOST = 65536;

function monotonic() {
  var t = process.hrtime();
  return t[0] * 1000 + Math.floor(t[1] / 1e6);
}

var REAL_CLOCK = {
  now: monotonic,
  setTimeout: function (fn, ms) { return setTimeout(fn, ms); },
  clearTimeout: function (id) { clearTimeout(id); }
};

/* A token goes into a request line, so only plain characters are taken. */
function cleanToken(value) {
  if (typeof value !== 'string' && typeof value !== 'number') { return ''; }
  var text = String(value).trim();
  return /^[A-Za-z0-9_-]{1,128}$/.test(text) ? text : '';
}

/* A frame from this side: always masked. */
function frame(opcode, payload) {
  var mask = crypto.randomBytes(4);
  var head = payload.length < 126 ? new Buffer([128 | opcode, 128 | payload.length])
    : new Buffer([128 | opcode, 254, (payload.length >> 8) & 255, payload.length & 255]);
  var body = new Buffer(payload.length);
  for (var i = 0; i < payload.length; i += 1) { body[i] = payload[i] ^ mask[i % 4]; }
  return Buffer.concat([head, mask, body]);
}

function create(options) {
  var opts = options || {};
  var clock = opts.clock || REAL_CLOCK;
  var port = opts.port || 8002;
  var name = new Buffer(String(opts.name || 'Remote'), 'utf8').toString('base64');
  var hosts = (opts.hosts || []).filter(function (h) { return typeof h === 'string' && /^[A-Za-z0-9.:_-]+$/.test(h); })
    .filter(function (h, i, all) { return all.indexOf(h) === i; });
  if (!hosts.length) { hosts = ['127.0.0.1']; }

  var token = '';
  var link = null;               /* the one connection */
  var act = null;                /* the ask() still under way: { tried, round, quick } */
  var pass = null;               /* the first go at the addresses with a kept token: { tried, quick } */
  var roundTimer = null;
  var why = [];                  /* the attempts of the last ask(), or the last one made alone */
  var whyTold = '';
  var stopped = false;
  var phase = 'idle';
  var since = clock.now();
  var hostAt = 0;
  var pause = PAUSE_FIRST_MS;
  var silentInRow = 0;
  var hungInRow = 0;
  var questionEndedAt = null;
  var retryTimer = null;
  var drainTimer = null;
  var pressed = null;            /* the last key dropped with no request open */
  var held = null;               /* the key that caused the open question */
  var waiting = [];              /* keys permitted but held back by the pace */
  var sentAt = [];
  var lastError = null;
  var counts = { asks: 0, attempts: 0, questions: 0, connects: 0, sent: 0, dropped: 0, refused: 0, silent: 0, hangups: 0 };

  function guarded(fn, argument) {
    try {
      return fn(argument);
    } catch (e) {
      lastError = 'callback';
      return undefined;
    }
  }

  function reasons() {
    return why.map(function (y) {
      return { address: y.address, got: y.got, events: y.events.slice(), error: y.error, http: y.http, ms: (y.ended === null ? clock.now() : y.ended) - y.began };
    });
  }

  function snapshot() {
    var out = { state: phase, since: since, forMs: clock.now() - since, host: hosts[hostAt % hosts.length],
      token: token !== '', connecting: link !== null && !link.ready, retrying: retryTimer !== null,
      waiting: waiting.length, lastError: lastError, why: reasons() };
    Object.keys(counts).forEach(function (k) { out[k] = counts[k]; });
    return out;
  }

  function enter(next) {
    if (phase === next) { return; }
    phase = next;
    since = clock.now();
    tell();
  }

  function whyNow() { return JSON.stringify(why.map(function (y) { return [y.address, y.got, y.events, y.error, y.http]; })); }
  function tell() {
    whyTold = whyNow();
    if (typeof opts.changed === 'function') { guarded(opts.changed, snapshot()); }
  }

  /* The end of an attempt: told also when only the reason is new. */
  function end(next) {
    if (phase !== next) { enter(next); } else if (whyTold !== whyNow()) { tell(); }
  }

  function keep(value) {
    token = value;
    if (typeof opts.saveToken === 'function') { guarded(opts.saveToken, value); }
  }

  function cancelRetry() {
    if (retryTimer !== null) { clock.clearTimeout(retryTimer); retryTimer = null; }
  }

  function retry(atLeast) {
    cancelRetry();
    var ms = Math.max(pause, atLeast || 0);
    pause = Math.min(pause * 2, PAUSE_MOST_MS);
    retryTimer = clock.setTimeout(function () {
      retryTimer = null;
      if (!stopped && !link && token) { open(); }
    }, ms);
  }

  /* ---- keys ---- */
  function pump() {
    if (drainTimer !== null) { return; }
    while (link && link.ready && waiting.length) {
      var now = clock.now();
      while (sentAt.length && now - sentAt[0] >= 1000) { sentAt.shift(); }
      if (sentAt.length >= KEYS_PER_SECOND) {
        drainTimer = clock.setTimeout(function () { drainTimer = null; pump(); }, sentAt[0] + 1000 - now);
        return;
      }
      var message = { method: 'ms.remote.control', params: { Cmd: 'Click', DataOfCmd: waiting.shift(), Option: 'false', TypeOfRemote: 'SendRemoteKey' } };
      link.socket.write(frame(1, new Buffer(JSON.stringify(message))));
      sentAt.push(now);
      counts.sent += 1;
    }
  }

  function enqueue(code) {
    waiting.push(code);
    while (waiting.length > KEYS_PER_SECOND) {
      var at = 0;
      for (var i = 0; i < waiting.length; i += 1) {
        if (MOVES[waiting[i]]) { at = i; break; }
      }
      waiting.splice(at, 1);
      counts.dropped += 1;
    }
    pump();
  }

  /* ---- the one connection ---- */
  function arm(c, ms, why) {
    if (c.timer !== null) { clock.clearTimeout(c.timer); }
    c.timer = clock.setTimeout(function () { c.timer = null; finish(c, why); }, ms);
  }

  /* how: 'refused', 'silent' or 'hangup' */
  function finish(c, how) {
    if (link !== c) { return; }
    link = null;
    if (c.timer !== null) { clock.clearTimeout(c.timer); c.timer = null; }
    if (drainTimer !== null) { clock.clearTimeout(drainTimer); drainTimer = null; }
    counts.dropped += waiting.length;
    waiting = [];
    if (c.socket) { c.socket.destroy(); }
    var now = clock.now();
    c.why.ended = now;
    if (!c.why.error && how === 'hangup') { c.why.error = 'closed'; }
    if (!c.why.error && how === 'silent') { c.why.error = 'no answer'; }

    if (c.ready) {
      held = null;
      counts.hangups += 1;
      if (now - c.readyAt >= QUESTION_GAP_MS) { pause = PAUSE_FIRST_MS; }
      if (token) { retry(); }
      end('off');
      return;
    }
    var quick = c.sent && how === 'hangup' && hosts.length > 1 && !c.why.events.length && now - c.sentAt < QUICK_MS;
    if (!c.sent || quick) {
      /* nothing reached a TV, or it closed at once: the next address may be tried */
      hostAt += 1;
      if (act) {
        act.tried += 1;
        act.quick = act.quick || quick;
        if (act.tried < hosts.length) { counts.hangups += quick ? 1 : 0; open(); return; }
        if (act.quick && act.round === 1) {
          counts.hangups += quick ? 1 : 0;
          act.round = 2;
          act.tried = 0;
          roundTimer = clock.setTimeout(function () { roundTimer = null; if (!stopped && act) { open(); } }, ROUND_MS);
          return;
        }
      } else if (pass) {
        pass.tried += 1;
        pass.quick = pass.quick || quick;
        if (quick && pass.tried < hosts.length) {
          /* counted with the slow tries, so that a start sends no more requests than before */
          hungInRow += 1;
          counts.hangups += 1;
          open();
          return;
        }
      }
    }
    var requested = c.sent || (act !== null && act.quick) || (pass !== null && pass.quick);
    if (requested || (pass && pass.tried >= hosts.length)) { pass = null; }
    act = null;
    held = null;
    if (!requested) {
      if (token) { retry(); }
      end('off');
      return;
    }
    questionEndedAt = now;
    if (how === 'refused') {
      counts.refused += 1;
      if (!c.asked) { keep(''); }
      end('refused');
    } else if (how === 'silent') {
      counts.silent += 1;
      if (!c.asked) {
        silentInRow += 1;
        if (silentInRow < SILENT_TOKEN_MOST) { retry(QUESTION_GAP_MS); }
      }
      end('silent');
    } else {
      counts.hangups += 1;
      if (!c.asked) {
        /* the request was sent: a TV that forgot the token may have queued a question for it */
        hungInRow += c.sent ? 1 : 0;
        if (hungInRow < HUNG_TOKEN_MOST) { retry(QUESTION_GAP_MS); }
      }
      end('off');
    }
  }

  /* An answer that is not the TV's remote interface. */
  function bad(c, what) {
    lastError = what;
    c.why.error = what;
    finish(c, 'hangup');
  }

  function message(c, payload) {
    var said = null;
    try { said = JSON.parse(payload.toString('utf8')); } catch (e) { lastError = 'not json'; return; }
    if (!said || typeof said !== 'object') { return; }
    if (typeof said.event === 'string' && /^[\w.]{1,60}$/.test(said.event)) {
      c.why.got = 'answered';
      if (c.why.events.length < WHY_MOST && !c.ready) { c.why.events.push(said.event); }
    }
    if (said.event === 'ms.channel.unauthorized') { finish(c, 'refused'); return; }
    if (said.event === 'ms.channel.timeOut') { finish(c, 'silent'); return; }
    if (said.event !== 'ms.channel.connect' || c.ready) { return; }
    c.ready = true;
    c.readyAt = clock.now();
    c.why.ended = c.readyAt;
    act = null;
    pass = null;
    if (c.timer !== null) { clock.clearTimeout(c.timer); c.timer = null; }
    silentInRow = 0;
    hungInRow = 0;
    counts.connects += 1;
    var given = cleanToken(said.data && said.data.token);
    if (given && given !== token) { keep(given); }
    var first = held;
    held = null;
    end('ready');
    if (link !== c) { return; }
    if (first && c.readyAt - first.at < HELD_MS) { enqueue(first.code); }
  }

  function read(c, data) {
    c.buffer = Buffer.concat([c.buffer, data]);
    if (!c.upgraded) {
      var end = c.buffer.toString('binary').indexOf('\r\n\r\n');
      if (end < 0) {
        if (c.buffer.length > HEAD_MOST) { bad(c, 'answer too long'); }
        return;
      }
      if (!/^HTTP\/1\.1 101[ \r]/.test(c.buffer.slice(0, end + 2).toString('binary'))) {
        c.why.http = Number((/^HTTP\/1\.[01] (\d{3})/.exec(c.buffer.slice(0, 16).toString('binary')) || [])[1]) || null;
        bad(c, 'no websocket');
        return;
      }
      c.upgraded = true;
      c.why.got = 'upgraded';
      c.buffer = c.buffer.slice(end + 4);
    }
    while (link === c && c.buffer.length >= 2) {
      var b = c.buffer;
      var opcode = b[0] & 15;
      var final_ = (b[0] & 128) !== 0;
      var masked = (b[1] & 128) !== 0;
      var length = b[1] & 127;
      var at = 2;
      if (length === 126) {
        if (b.length < 4) { return; }
        length = b.readUInt16BE(2);
        at = 4;
      }
      /* a server sends no mask and, here, nothing over 64 KB */
      if (masked || length === 127 || length > FRAME_MOST) { bad(c, 'bad frame'); return; }
      if (b.length < at + length) { return; }
      var payload = b.slice(at, at + length);
      c.buffer = b.slice(at + length);
      if (opcode === 8) {
        finish(c, 'hangup');
      } else if (opcode === 9) {
        if (length < 126) { c.socket.write(frame(10, payload)); }
      } else if (opcode === 1 || (opcode === 0 && c.parts)) {
        c.parts = opcode === 1 ? payload : Buffer.concat([c.parts, payload]);
        if (c.parts.length > FRAME_MOST) { bad(c, 'bad frame'); return; }
        if (final_) {
          var whole = c.parts;
          c.parts = null;
          message(c, whole);
        }
      }
    }
  }

  /* What an error was, in words that cannot hold an address. */
  function named(e) {
    var tlsSaid = /SSL routines:\w*:([\w ]+)/.exec(String(e.message));
    return String(e.code || (tlsSaid ? 'tls ' + tlsSaid[1] : 'socket error')).slice(0, 40);
  }

  function open() {
    var host = hosts[hostAt % hosts.length];
    var c = { asked: !token, socket: null, sentAt: 0, timer: null, buffer: new Buffer(0), parts: null,
      sent: false, upgraded: false, ready: false, readyAt: 0 };
    link = c;
    counts.attempts += 1;
    if (!act && !(pass && pass.quick)) { why = []; }
    /* got: nothing, connected, sent, upgraded or answered */
    c.why = { address: host === '127.0.0.1' ? 'loop' : 'own', got: 'nothing', events: [], error: null, http: null, began: clock.now(), ended: null };
    why.push(c.why);
    if (why.length > WHY_MOST) { why.shift(); }
    function ended(e) {
      if (e) { lastError = named(e); }
      if (e && link === c) { c.why.error = lastError; }
      finish(c, 'hangup');
    }
    try {
      c.socket = tls.connect({ host: host, port: port, rejectUnauthorized: false }, function () {
        if (link !== c) { return; }
        var path = '/api/v2/channels/samsung.remote.control?name=' + name + (token ? '&token=' + token : '');
        c.socket.write('GET ' + path + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\nUpgrade: websocket\r\n' +
          'Connection: Upgrade\r\nSec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') +
          '\r\nSec-WebSocket-Version: 13\r\n\r\n');
        c.sent = true;
        c.sentAt = clock.now();
        c.why.got = 'sent';
        if (c.asked) { counts.questions += 1; }
        arm(c, WAIT_MS, 'silent');
      });
      c.socket.on('connect', function () { if (c.why.got === 'nothing') { c.why.got = 'connected'; } });
      c.socket.on('error', ended);
      c.socket.on('end', function () { ended(); });
      c.socket.on('close', function () { ended(); });
      c.socket.on('data', function (data) {
        if (link !== c) { return; }
        try {
          read(c, data);
        } catch (e) {
          bad(c, 'bad answer');
        }
      });
      c.socket.setKeepAlive(true, 30000);
      arm(c, CONNECT_MS, 'hangup');
    } catch (e) {
      lastError = String(e.code || 'connect failed').slice(0, 40);
      c.why.error = lastError;
      arm(c, 0, 'hangup');
    }
  }

  /* ---- what the caller has ---- */
  function key(named) {
    if (stopped || !CODES.hasOwnProperty(named)) { return false; }
    if (link && link.ready) { enqueue(CODES[named]); return true; }
    counts.dropped += 1;
    if (!link && !act) { pressed = { code: CODES[named], at: clock.now() }; }
    return false;
  }

  /* One act of the owner. False when nothing was started: already open, or too soon. */
  function ask() {
    if (stopped || link || act) { return false; }
    var now = clock.now();
    if (questionEndedAt !== null && now - questionEndedAt < QUESTION_GAP_MS) { return false; }
    cancelRetry();
    pause = PAUSE_FIRST_MS;
    silentInRow = 0;
    hungInRow = 0;
    counts.asks += 1;
    held = pressed && now - pressed.at <= CAUSE_MS ? pressed : null;
    pressed = null;
    why = [];
    pass = null;
    act = { tried: 0, round: 1, quick: false };
    if (!token) { enter('asking'); }
    if (!link && !stopped) { open(); }
    return true;
  }

  function stop() {
    if (stopped) { return; }
    stopped = true;
    cancelRetry();
    var c = link;
    link = null;
    act = null;
    pass = null;
    if (roundTimer !== null) { clock.clearTimeout(roundTimer); roundTimer = null; }
    if (drainTimer !== null) { clock.clearTimeout(drainTimer); drainTimer = null; }
    waiting = [];
    held = null;
    pressed = null;
    if (c) {
      if (c.timer !== null) { clock.clearTimeout(c.timer); }
      if (c.socket) { c.socket.destroy(); }
    }
    enter('off');
  }

  if (typeof opts.loadToken === 'function') { token = cleanToken(guarded(opts.loadToken)); }
  if (token) {
    phase = 'off';
    pass = { tried: 0, quick: false };
    retryTimer = clock.setTimeout(function () {
      retryTimer = null;
      if (!stopped && !link && token) { open(); }
    }, 0);
  }

  return { key: key, ask: ask, state: snapshot, stop: stop };
}

module.exports = { create: create };
