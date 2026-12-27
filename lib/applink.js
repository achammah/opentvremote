/* The local HTTP side between this program and the app's page on the same TV: the frozen contract
   docs/page.md. Bound to 127.0.0.1 only. Node 4.4.3.

   create({ token, port, state, front, inUse, fail }) returns:
     start(), stop()
     push(event)    an event for the page; returns its number n
     drop(types)    forgets the waiting events of these types
     collected()    the highest n the page has said it has
     inFront()      the page's last front was true and a request is open or closed under 3 s ago
     placed()       a page has told this start of the program where it is: hidden, or in front as above
     info           { listening, error } for the status
   state(fields) receives what the page tells: video, field, speed, ask; front(bool) each change of
   inFront(); inUse(), when given, each POST with front true, also when nothing changed by it.
   The token, the texts and the code are never logged. */
var http = require('http');
var crypto = require('crypto');
var url = require('url');

var HOST = '127.0.0.1';
var PORT = 8823;
var HOLD_MS = 20000;       /* one request is held open at most this long */
var FRESH_MS = 2000;       /* an event not collected by then is dropped; the newest text is not */
var GONE_MS = 3000;        /* no request for this long: the page is not in front */
var RETRY_MS = 5000;       /* the port is taken: tried again */
var BODY_MOST = 65536;
var WAITING_MOST = 64;
var SPEEDS = [0.75, 1, 1.35];
/* Events that tell a state, not an act: only the newest of each is kept, whatever its age, and the page
   gets all of them again when it starts and at each POST with front true. */
var STATES = ['code', 'tvkeys', 'settings'];

/* Milliseconds that only go forward: the TV's date may jump when it is set from the network. */
function monotonic() {
  var t = process.hrtime();
  return t[0] * 1000 + t[1] / 1e6;
}

function digest(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }

/* Every character is compared, so that the time tells nothing about the token. */
function same(a, b) {
  var x = digest(a);
  var y = digest(b);
  var diff = 0;
  var i;
  for (i = 0; i < x.length; i += 1) { diff |= x.charCodeAt(i) ^ y.charCodeAt(i); }
  return diff === 0;
}

function isMap(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function create(options) {
  var opts = options || {};
  var now = opts.now || monotonic;
  var boot = crypto.randomBytes(8).toString('hex');
  var info = { listening: null, error: null };
  var server = null;
  var sockets = [];
  var stopped = false;
  var retryTimer = null;

  var last = 0;             /* the number of the newest event */
  var acked = 0;
  var waiting = [];         /* { at, event } */
  var present = {};         /* the newest event of each state */
  var open = null;          /* the one request held: { res, after, timer, tick } */
  var closedAt = -Infinity;

  var front = false;        /* what the page said last */
  var was = false;          /* inFront() as last told */
  var placed = false;       /* a page was hidden or in front since this start */
  var goneTimer = null;
  /* The order of what the page told and of its requests, to tell an old page's words from a new one's. */
  var tick = 0;
  var toldAt = {};
  var closedTick = 0;

  function fail(where, e) { if (opts.fail) { opts.fail(where, e); } }

  /* ---- in front or not ---- */
  function inFront() { return front && (open !== null || now() - closedAt < GONE_MS); }

  function look() {
    var is = inFront();
    if (goneTimer !== null) { clearTimeout(goneTimer); goneTimer = null; }
    if (is && open === null) {
      goneTimer = setTimeout(function () { goneTimer = null; look(); }, Math.max(1, Math.ceil(closedAt + GONE_MS - now())));
    }
    if (is) { placed = true; }
    if (is === was) { return; }
    was = is;
    drop(['move', 'lean']);
    if (opts.front) { opts.front(is); }
  }

  /* ---- events ---- */
  function drop(types) {
    waiting = waiting.filter(function (w) { return types.indexOf(w.event.type) < 0; });
  }

  function stays(event) { return event.type === 'text' || STATES.indexOf(event.type) >= 0; }

  function prune() {
    var t = now();
    waiting = waiting.filter(function (w) {
      return stays(w.event) || t - w.at <= FRESH_MS;
    });
  }

  function add(event) {
    var i;
    last += 1;
    event.n = last;
    waiting.push({ at: now(), event: event });
    if (waiting.length > WAITING_MOST) {
      for (i = 0; stays(waiting[i].event); i += 1) { /* the oldest act goes, never a state or the text */ }
      waiting.splice(i, 1);
    }
  }

  /* The states once more, as new events. */
  function again() {
    STATES.forEach(function (type) {
      if (present[type]) {
        drop([type]);
        add(JSON.parse(JSON.stringify(present[type])));
      }
    });
  }

  function reply(res, status, body) {
    var text = body === null ? '' : JSON.stringify(body);
    var head = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text, 'utf8') };
    if (body !== null) { head['Content-Type'] = 'application/json'; }
    res.writeHead(status, head);
    res.end(text);
  }

  function finish(request, upTo, events) {
    clearTimeout(request.timer);
    if (open === request) {
      open = null;
      closedAt = now();
      tick += 1;
      closedTick = tick;
    }
    reply(request.res, 200, { boot: boot, last: upTo, events: events });
  }

  /* Answers the open request when there is something it has not had. */
  function deliver() {
    var due;
    if (!open) { return; }
    prune();
    due = waiting.filter(function (w) { return w.event.n > open.after; }).map(function (w) { return w.event; });
    if (!due.length) { return; }
    finish(open, last, due);
    look();
  }

  function push(event) {
    var copy = {};
    Object.keys(event).forEach(function (k) { copy[k] = event[k]; });
    if (copy.type === 'lean' || stays(copy)) { drop([copy.type]); }
    if (STATES.indexOf(copy.type) >= 0) { present[copy.type] = event; }
    add(copy);
    deliver();
    return copy.n;
  }

  /* A page that starts. What an earlier page told is over; what this one told before asking stands. */
  function newPage() {
    var line = open ? open.tick : closedTick;
    var over = {};
    if (toldAt.front && toldAt.front < line) { front = false; }
    if (toldAt.video && toldAt.video < line) { over.video = null; }
    if (toldAt.field && toldAt.field < line) { over.field = { open: false }; }
    waiting = [];
    acked = last;
    if (Object.keys(over).length && opts.state) { opts.state(over); }
  }

  function events(req, res, query) {
    var fresh = query.boot !== boot;
    var after = fresh ? last : Math.min(last, Math.max(0, Math.floor(Number(query.after)) || 0));
    var request = { res: res, after: after, timer: null, tick: 0 };
    if (fresh) { newPage(); }
    /* The older request learns nothing new, so it is told nothing was sent. */
    if (open) { finish(open, open.after, []); }
    tick += 1;
    request.tick = tick;
    open = request;
    if (fresh) {
      finish(request, last, []);
      again();
      look();
      return;
    }
    acked = Math.max(acked, after);
    waiting = waiting.filter(function (w) { return w.event.n > after; });
    prune();
    /* The page may be killed without a word: its connection then closes. */
    res.on('close', function () {
      if (open !== request) { return; }
      clearTimeout(request.timer);
      open = null;
      closedAt = now();
      tick += 1;
      closedTick = tick;
      look();
    });
    request.timer = setTimeout(function () {
      if (open === request) { finish(request, last, []); look(); }
    }, opts.holdMs || HOLD_MS);
    look();
    deliver();
  }

  /* ---- what the page tells ---- */
  function told(given) {
    var fields = {};
    tick += 1;
    if (given.video === null || isMap(given.video)) { fields.video = given.video; toldAt.video = tick; }
    if (isMap(given.field) && typeof given.field.open === 'boolean') {
      fields.field = { open: given.field.open };
      if (typeof given.field.text === 'string') { fields.field.text = given.field.text; }
      toldAt.field = tick;
    }
    if (isMap(given.settings) && SPEEDS.indexOf(given.settings.speed) >= 0) { fields.speed = given.settings.speed; }
    if (given.ask === true) { fields.ask = true; }
    if (typeof given.front === 'boolean') { front = given.front; toldAt.front = tick; if (!front) { placed = true; } }
    if (Object.keys(fields).length && opts.state) { opts.state(fields); }
    look();
    if (given.front === true) {
      if (opts.inUse) { opts.inUse(); }
      again();
      deliver();
    }
  }

  function readState(req, res) {
    var parts = [];
    var size = 0;
    var refused = false;
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > BODY_MOST) {
        if (!refused) { refused = true; parts = []; reply(res, 413, null); }
        return;
      }
      parts.push(chunk);
    });
    req.on('end', function () {
      var given;
      if (refused) { return; }
      try { given = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch (e) { given = null; }
      if (!isMap(given)) { reply(res, 400, null); return; }
      try {
        told(given);
        reply(res, 200, { ok: true });
      } catch (e) {
        fail('applink state', e);
        reply(res, 500, null);
      }
    });
  }

  function answer(req, res) {
    var asked = url.parse(req.url, true);
    if (typeof asked.query.token !== 'string' || !same(asked.query.token, opts.token)) { reply(res, 403, null); return; }
    if (req.method === 'GET' && asked.pathname === '/events') { events(req, res, asked.query); return; }
    if (req.method === 'POST' && asked.pathname === '/state') { readState(req, res); return; }
    reply(res, 404, null);
  }

  function listen() {
    server.listen(opts.port === undefined ? PORT : opts.port, HOST);
  }

  function start() {
    if (!opts.token) { info.error = 'no app token'; return; }
    server = http.createServer(function (req, res) {
      try { answer(req, res); } catch (e) {
        fail('applink', e);
        try { res.end(); } catch (e2) { fail('applink end', e2); }
      }
    });
    server.on('connection', function (socket) {
      socket.setNoDelay(true);
      sockets.push(socket);
      socket.on('close', function () { sockets.splice(sockets.indexOf(socket), 1); });
    });
    server.on('listening', function () { info.listening = server.address(); info.error = null; });
    server.on('error', function (e) {
      var said = String(e.code || e.message);
      if (info.error !== said) { info.error = said; fail('applink port', e); }
      if (stopped || info.listening || retryTimer !== null) { return; }
      retryTimer = setTimeout(function () { retryTimer = null; if (!stopped) { listen(); } }, RETRY_MS);
    });
    listen();
  }

  function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    clearTimeout(goneTimer);
    goneTimer = null;
    if (open) { clearTimeout(open.timer); open = null; }
    front = false;
    if (server && info.listening) { server.close(); }
    info.listening = null;
    sockets.slice(0).forEach(function (s) { s.destroy(); });
  }

  return { start: start, stop: stop, push: push, drop: drop, inFront: inFront, info: info,
    placed: function () { return placed; },
    collected: function () { return acked; } };
}

module.exports.create = create;
module.exports.monotonic = monotonic;
