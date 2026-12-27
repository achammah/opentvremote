/* A stand-in for the remote interface of one 2017 Samsung TV (TLS, WebSocket), for tests on
   127.0.0.1 only. Its behaviour, from what that TV did:
   - a request with no permission: the WebSocket opens, then silence; the question shows late;
   - requests are queued: a request that hangs up still gets its question, and the answer goes to it;
   - while a request waits, every later one stays silent, one with a valid token too;
   - several connections at once: the service stops answering, its plain page too, until a restart.
   What the TV does on Deny and with a token it does not know was NOT seen: ms.channel.unauthorized
   is assumed, and badToken 'asks' is the other possibility (it asks again, as if no token).
   The clock is the test's. */
var tls = require('tls');
var crypto = require('crypto');
var childProcess = require('child_process');

var FORBIDDEN_PORTS = [8822, 49153];
var certificate = null;

/* A certificate made for this run, both parts read from openssl's output: nothing is written. */
function makeCertificate() {
  if (certificate) { return certificate; }
  var out = childProcess.execSync('openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=tv-stand-in ' +
    '-keyout /dev/stdout -out /dev/stdout', { stdio: ['pipe', 'pipe', 'pipe'] }).toString();
  var key = out.match(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/);
  var cert = out.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
  if (!key || !cert) { throw new Error('openssl gave no key or certificate'); }
  certificate = { key: key[0] + '\n', cert: cert[0] + '\n' };
  return certificate;
}

function serverFrame(opcode, payload) {
  var head;
  if (payload.length < 126) {
    head = new Buffer([128 | opcode, payload.length]);
  } else {
    head = new Buffer([128 | opcode, 126, payload.length >> 8, payload.length & 255]);
  }
  return Buffer.concat([head, payload]);
}

function create(options, done) {
  var clock = options.clock;
  var queue = [];
  var live = [];
  var issued = 0;
  var tv = {
    port: 0,
    tokens: [],
    badToken: 'refuses',          /* or 'asks' */
    stuck: false,
    mute: false,                  /* answers no upgrade, for a single request */
    garbage: null,                /* function (connection): replaces every answer */
    showAfter: 2000,              /* the question shows this late */
    answerAfter: 3400,            /* from Allow to the connect event */
    questions: 0,                 /* requests the TV will ask the owner about */
    shown: 0,
    requests: [],                 /* every upgrade request: { token, name, path, at } */
    keys: [],                     /* every key received: { key, at, connection, message } */
    pongs: [],
    open: 0,
    maxOpen: 0,
    lostAllows: 0
  };

  function send(connection, object) {
    if (!connection.gone) { connection.socket.write(serverFrame(1, new Buffer(JSON.stringify(object)))); }
  }

  function welcome(connection, token) {
    connection.ready = true;
    var data = { clients: [], id: 'x' };
    if (token) { data.token = token; }
    send(connection, { data: data, event: 'ms.channel.connect' });
  }

  function showNext() {
    var head = queue[0];
    if (!head || head.showing || head.permitted || tv.stuck) { return; }
    head.showing = true;
    head.timer = clock.setTimeout(function () { head.shown = true; tv.shown += 1; }, tv.showAfter);
  }

  /* Requests with a valid token that waited behind a question are answered once it is gone. */
  function drain() {
    while (queue.length && queue[0].permitted) {
      var next = queue.shift();
      if (!next.gone) { welcome(next, null); }
    }
    showNext();
  }

  tv.pending = function () { return queue.length; };
  tv.question = function () { return !!(queue[0] && queue[0].shown); };
  tv.connections = function () { return live.slice(); };

  tv.allow = function () {
    var head = queue[0];
    if (!head || !head.shown) { return false; }
    queue.shift();
    issued += 1;
    var token = String(10000000 + issued);
    tv.tokens.push(token);
    if (head.gone) {
      tv.lostAllows += 1;
    } else {
      clock.setTimeout(function () {
        send(head, { event: 'ms.remote.touchDisable' });
        welcome(head, token);
      }, tv.answerAfter);
    }
    drain();
    return true;
  };

  tv.deny = function () {
    var head = queue[0];
    if (!head || !head.shown) { return false; }
    queue.shift();
    send(head, { event: 'ms.channel.unauthorized' });
    if (!head.gone) { head.socket.end(serverFrame(8, new Buffer(0))); }
    drain();
    return true;
  };

  /* The TV is switched off (nothing listens on its port), and on again. */
  tv.off = function () { tv.drop(); server.close(); };
  tv.on = function (done_) { server.listen(tv.port, options.address || '127.0.0.1', done_); };

  tv.drop = function () { live.slice().forEach(function (c) { c.socket.destroy(); }); };

  tv.restart = function (forgetTokens) {
    queue.forEach(function (c) { if (c.timer) { clock.clearTimeout(c.timer); } });
    queue = [];
    tv.stuck = false;
    tv.drop();
    if (forgetTokens) { tv.tokens = []; }
  };

  tv.ping = function (text) {
    live.forEach(function (c) { if (c.upgraded) { c.socket.write(serverFrame(9, new Buffer(text))); } });
  };

  function request(connection, head) {
    var line = head.split('\r\n')[0].split(' ');
    var path = line[1] || '';
    if (path === '/api/v2/') {
      connection.socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}');
      return;
    }
    var name = /[?&]name=([^&]*)/.exec(path);
    var token = /[?&]token=([^&]*)/.exec(path);
    tv.requests.push({ path: path.split('?')[0], name: name ? name[1] : null, token: token ? token[1] : null, at: clock.now() });
    if (path.split('?')[0] !== '/api/v2/channels/samsung.remote.control' || !/upgrade: websocket/i.test(head)) {
      connection.socket.destroy();
      return;
    }
    if (tv.mute) { return; }
    if (tv.garbage) { tv.garbage(connection); return; }
    var key = /sec-websocket-key: *([^\r\n]+)/i.exec(head);
    var accept = crypto.createHash('sha1').update((key ? key[1] : '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    connection.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    connection.upgraded = true;
    var given = token ? token[1] : null;
    if (given !== null && tv.tokens.indexOf(given) >= 0) {
      connection.permitted = true;
      if (queue.length) { queue.push(connection); } else { clock.setTimeout(function () { welcome(connection, null); }, 100); }
    } else if (given !== null && tv.badToken === 'refuses') {
      clock.setTimeout(function () {
        send(connection, { event: 'ms.channel.unauthorized' });
        if (!connection.gone) { connection.socket.end(serverFrame(8, new Buffer(0))); }
      }, 100);
    } else {
      tv.questions += 1;
      queue.push(connection);
      showNext();
    }
  }

  function frames(connection) {
    var b = connection.buffer;
    while (b.length >= 2) {
      var opcode = b[0] & 15;
      var masked = (b[1] & 128) !== 0;
      var length = b[1] & 127;
      var at = 2;
      if (length === 126) {
        if (b.length < 4) { break; }
        length = b.readUInt16BE(2);
        at = 4;
      }
      var mask = masked ? b.slice(at, at + 4) : null;
      if (masked) { at += 4; }
      if (b.length < at + length) { break; }
      var payload = new Buffer(length);
      for (var i = 0; i < length; i += 1) { payload[i] = masked ? b[at + i] ^ mask[i % 4] : b[at + i]; }
      b = b.slice(at + length);
      if (!masked) { connection.socket.destroy(); break; }   /* a client must mask */
      if (opcode === 10) {
        tv.pongs.push(payload.toString());
      } else if (opcode === 1) {
        var message = null;
        try { message = JSON.parse(payload.toString()); } catch (e) { message = null; }
        /* a key counts only from a connection the owner permitted */
        if (message && connection.ready && message.method === 'ms.remote.control') {
          tv.keys.push({ key: message.params.DataOfCmd, at: clock.now(), connection: connection.id, message: message });
        }
      }
    }
    connection.buffer = b;
  }

  var made = makeCertificate();
  var ids = 0;
  var server = tls.createServer({ key: made.key, cert: made.cert }, function (socket) {
    ids += 1;
    var connection = { id: ids, socket: socket, buffer: new Buffer(0), upgraded: false, gone: false };
    live.push(connection);
    tv.open = live.length;
    tv.maxOpen = Math.max(tv.maxOpen, live.length);
    if (live.length > 2) { tv.stuck = true; }
    function gone() {
      if (connection.gone) { return; }
      connection.gone = true;
      live.splice(live.indexOf(connection), 1);
      tv.open = live.length;
    }
    socket.on('error', gone);
    socket.on('end', function () { gone(); socket.end(); });
    socket.on('close', gone);
    socket.on('data', function (d) {
      if (tv.stuck) { return; }
      connection.buffer = Buffer.concat([connection.buffer, d]);
      if (!connection.head) {
        var end = connection.buffer.toString('binary').indexOf('\r\n\r\n');
        if (end < 0) { return; }
        connection.head = true;
        var head = connection.buffer.slice(0, end).toString();
        connection.buffer = connection.buffer.slice(end + 4);
        request(connection, head);
      }
      if (connection.upgraded) { frames(connection); }
    });
  });
  server.on('clientError', function () {});

  tv.close = function (closed) {
    tv.drop();
    server.close(closed);
  };

  /* options.address and options.port: a second address of the same TV, for a caller that has two. */
  function listen() {
    server.listen(options.port || 0, options.address || '127.0.0.1', function () {
      var port = server.address().port;
      if (FORBIDDEN_PORTS.indexOf(port) >= 0) { server.close(listen); return; }
      tv.port = port;
      done(tv);
    });
  }
  listen();
}

module.exports = { create: create };
