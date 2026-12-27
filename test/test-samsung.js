/* drivers/samsung.js against test/tv-stand-in.js, on 127.0.0.1 only. Time is the test's
   own clock: it moves only when a step says so, so 5 minutes of waiting take no real time.
   PAIR_ROOT points at another copy of the program. */
var path = require('path');
var childProcess = require('child_process');


var net = require('net');
var tls = require('tls');
var crypto = require('crypto');
var standIn = require('./tv-stand-in.js');
var root = process.env.PAIR_ROOT || path.join(__dirname, '..');
var tvkeys = require(path.join(root, 'drivers', 'samsung.js'));

var printed = [];
[process.stdout, process.stderr].forEach(function (stream) {
  var write = stream.write;
  stream.write = function (chunk) { printed.push(String(chunk)); return write.apply(stream, arguments); };
});

var failures = [];
var thrown = [];
var table = [];
var allTokens = [];
var current = null;
process.on('uncaughtException', function (e) { thrown.push((current || '?') + ': ' + e.message); });

function check(truth, what) {
  if (!truth) { failures.push(current + ': ' + what); console.log('FAIL ' + current + ': ' + what); }
}

/* ---- the clock ---- */
function makeClock() {
  var now = 1000000;
  var timers = [];
  var ids = 0;
  return {
    now: function () { return now; },
    setTimeout: function (fn, ms) {
      ids += 1;
      timers.push({ id: ids, at: now + Math.max(0, ms), fn: fn });
      return ids;
    },
    clearTimeout: function (id) { timers = timers.filter(function (t) { return t.id !== id; }); },
    next: function (limit) {
      var best = null;
      timers.forEach(function (t) {
        if (t.at <= limit && (!best || t.at < best.at || (t.at === best.at && t.id < best.id))) { best = t; }
      });
      return best;
    },
    fire: function (t) { this.clearTimeout(t.id); now = t.at; t.fn(); },
    moveTo: function (at) { now = at; }
  };
}

/* ---- steps: a case is a list of functions, each given next ---- */
function World(tv, clock) {
  this.tv = tv;
  this.clock = clock;
  this.saved = [];
  this.states = [];
  this.clients = [];
}

World.prototype.client = function (stored, more) {
  var self = this;
  var options = {
    hosts: ['127.0.0.1'], port: this.tv.port, name: 'Test Remote', clock: this.clock,
    loadToken: function () { return stored; },
    saveToken: function (t) { self.saved.push(t); },
    changed: function (s) { self.states.push(s); }
  };
  Object.keys(more || {}).forEach(function (k) { options[k] = more[k]; });
  var c = tvkeys.create(options);
  this.clients.push(c);
  return c;
};

World.prototype.mark = function () {
  return [this.tv.requests.length, this.tv.keys.length, this.tv.pongs.length, this.tv.open, this.states.length,
    this.clients.map(function (c) { var s = c.state(); return s.state + s.attempts + s.sent + s.connecting; }).join()].join('|');
};

/* Real network traffic has settled: nothing seen to change for a while. */
World.prototype.settle = function (done) {
  var self = this;
  var last = this.mark();
  var quiet = 0;
  var rounds = 0;
  (function look() {
    setTimeout(function () {
      var now = self.mark();
      quiet = now === last ? quiet + 1 : 0;
      last = now;
      rounds += 1;
      if (quiet >= 4 || rounds > 100) { done(); } else { look(); }
    }, 15);
  }());
};

/* Moves the clock by ms, one timer at a time, letting the network settle after each. */
function after(ms) {
  return function (w, next) {
    w.settle(function () {
      var end = w.clock.now() + ms;
      var fired = 0;
      (function step() {
        var t = w.clock.next(end);
        fired += 1;
        if (!t || fired > 2000) {
          check(fired <= 2000, 'more than 2000 timers within ' + ms + ' ms');
          w.clock.moveTo(end);
          w.settle(next);
          return;
        }
        w.clock.fire(t);
        w.settle(step);
      }());
    });
  };
}

function then(fn) { return function (w, next) { fn(w); w.settle(next); }; }

function theCase(name, steps) { return { name: name, steps: steps }; }

function allowed(w, c) {
  return [
    then(function () { c().ask(); }),
    after(2000),
    then(function () { check(w.tv.allow(), 'no question to allow'); }),
    after(3400)
  ];
}

function series(steps, w, done) {
  var at = 0;
  (function next() {
    if (at >= steps.length) { done(); return; }
    var step = steps[at];
    at += 1;
    if (Array.isArray(step)) { series(step, w, next); return; }
    step(w, next);
  }());
}

/* ---- the cases ---- */
function cases() {
  var list = [];
  var c;
  var get = function () { return c; };
  function add(name, build) { list.push({ name: name, build: build }); }

  add('first permission', function (w) {
    return [
      then(function () { c = w.client(''); }),
      after(3600000),
      then(function () {
        check(w.tv.requests.length === 0, 'a request before ask(): ' + w.tv.requests.length);
        check(c.state().state === 'idle', 'state before ask ' + c.state().state);
        check(c.ask() === true, 'ask() not taken');
        check(c.state().state === 'asking', 'state ' + c.state().state);
        check(c.ask() === false, 'second ask() while asking was taken');
      }),
      after(2000),
      then(function () { w.tv.allow(); }),
      after(3400),
      then(function () {
        check(c.state().state === 'ready', 'state after Allow ' + c.state().state);
        check(w.saved.length === 1 && w.saved[0] === w.tv.tokens[0], 'token not given to saveToken once');
        var r = w.tv.requests[0] || {};
        check(r.path === '/api/v2/channels/samsung.remote.control' && r.name === new Buffer('Test Remote').toString('base64') && r.token === null, 'request path');
        ['home', 'left', 'right', 'up', 'down', 'ok', 'back', 'volup', 'voldown', 'mute', 'playpause'].forEach(function (k) { check(c.key(k) === true, 'key ' + k + ' refused'); });
        check(c.key('power') === false && c.key('toString') === false, 'an unknown key was taken');
        w.tv.ping('are you there');
      }),
      then(function () {
        var got = w.tv.keys.map(function (k) { return k.key; }).join(' ');
        check(got === 'KEY_HOME KEY_LEFT KEY_RIGHT KEY_UP KEY_DOWN KEY_ENTER KEY_RETURN KEY_VOLUP KEY_VOLDOWN KEY_MUTE KEY_PLAY', 'keys received: ' + got);
        check(JSON.stringify((w.tv.keys[0] || {}).message) === '{"method":"ms.remote.control","params":{"Cmd":"Click","DataOfCmd":"KEY_HOME","Option":"false","TypeOfRemote":"SendRemoteKey"}}', 'key message');
        check(w.tv.pongs.join() === 'are you there', 'ping not answered');
        var s = c.state();
        check(s.asks === 1 && s.questions === 1 && s.sent === 11 && s.connects === 1 && typeof s.since === 'number', 'counts ' + JSON.stringify(s));
        check(JSON.stringify(w.states).indexOf(w.tv.tokens[0]) < 0 && JSON.stringify(s).indexOf(w.tv.tokens[0]) < 0, 'token in the state');
        c.stop();
        check(c.state().state === 'off' && c.ask() === false && c.key('home') === false, 'stop()');
      }),
      after(3600000),
      then(function () { check(w.tv.requests.length === 1 && w.tv.open === 0, 'something after stop()'); })
    ];
  });

  add('late Allow', function (w) {
    return [
      then(function () { c = w.client(''); c.ask(); }),
      after(240000),
      then(function () {
        check(w.tv.requests.length === 1 && w.tv.open === 1, 'requests ' + w.tv.requests.length + ', open ' + w.tv.open);
        check(c.ask() === false, 'ask() doubled the open request');
        w.tv.allow();
      }),
      after(3400),
      then(function () { check(c.state().state === 'ready' && w.tv.requests.length === 1, 'not ready on the one request: ' + c.state().state); })
    ];
  });

  add('Deny', function (w) {
    return [
      then(function () { c = w.client(''); c.key('home'); c.ask(); }),
      after(2000),
      then(function () { w.tv.deny(); }),
      then(function () { check(c.state().state === 'refused', 'state ' + c.state().state); }),
      after(30000),
      then(function () { check(c.ask() === false, 'a question under 60 s after the refusal'); }),
      after(3600000),
      then(function () { check(w.tv.requests.length === 1, 'asked again by itself: ' + w.tv.requests.length); c.ask(); }),
      after(2000),
      then(function () { w.tv.allow(); }),
      after(3400),
      then(function () { check(c.state().state === 'ready' && w.tv.keys.length === 0, 'the key of the refused question was sent'); })
    ];
  });

  add('silence', function (w) {
    return [
      then(function () { c = w.client(''); c.ask(); }),
      after(299000),
      then(function () { check(c.state().state === 'asking' && w.tv.open === 1, 'gave up before 5 min: ' + c.state().state); }),
      after(2000),
      then(function () { check(c.state().state === 'silent' && w.tv.open === 0, 'state after 5 min: ' + c.state().state + ', open ' + w.tv.open); }),
      after(30000),
      then(function () { check(c.ask() === false, 'a question under 60 s after the silence'); }),
      after(7200000),
      then(function () { check(w.tv.requests.length === 1, 'asked again by itself: ' + w.tv.requests.length); })
    ];
  });

  add('hang-up while asking', function (w) {
    return [
      then(function () { c = w.client(''); c.ask(); }),
      then(function () { w.tv.drop(); }),
      then(function () { check(c.state().state === 'off', 'state ' + c.state().state); check(c.ask() === false, 'ask() under 60 s after the hang-up'); }),
      after(3600000),
      then(function () { check(w.tv.requests.length === 1, 'asked again by itself: ' + w.tv.requests.length); })
    ];
  });

  add('queue left by dead requests', function (w) {
    var dead;
    return [
      function (ww, next) {
        dead = tls.connect({ host: '127.0.0.1', port: ww.tv.port, rejectUnauthorized: false }, function () {
          dead.write('GET /api/v2/channels/samsung.remote.control?name=ZGVhZA== HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\n\r\n');
          ww.settle(function () { dead.destroy(); ww.settle(next); });
        });
      },
      then(function () { check(w.tv.pending() === 1, 'the dead request is not queued'); c = w.client(''); c.ask(); }),
      after(2000),
      then(function () { check(w.tv.allow() && w.tv.lostAllows === 1, 'the Allow did not go to the dead request'); }),
      after(10000),
      then(function () {
        check(c.state().state === 'asking' && w.tv.requests.length === 2 && w.tv.open === 1, 'a second request beside the queued one');
        check(w.tv.question() === true, 'our question is not on screen');
        w.tv.allow();
      }),
      after(3400),
      then(function () { check(c.state().state === 'ready', 'state ' + c.state().state); w.otherQuestions = 1; })
    ];
  });

  add('restart with a token', function (w) {
    var times;
    return [
      then(function () { w.tv.tokens.push('55550001'); c = w.client('55550001'); }),
      after(200),
      then(function () {
        check(c.state().state === 'ready' && w.tv.questions === 0, 'not ready with the token: ' + c.state().state);
        check(w.tv.requests[0] && w.tv.requests[0].token === '55550001', 'token not sent');
        check(c.ask() === false, 'ask() opened a second connection');
      }),
      after(120000),
      then(function () { w.tv.restart(false); }),
      after(2100),
      then(function () { check(c.state().state === 'ready' && w.tv.requests.length === 2, 'no reconnect 2 s after a restart'); }),
      /* up for over a minute, so the pauses start again from 2 s; then the TV goes away and every
         attempt is noted with its time */
      after(120000),
      function (ww, next) {
        ww.tv.close(function () {});
        times = [ww.clock.now()];
        var seen = c.state().attempts;
        ww.settle(function () {
          (function step(left) {
            var t = ww.clock.next(ww.clock.now() + 400000);
            if (!t || left === 0) { next(); return; }
            ww.clock.fire(t);
            if (c.state().attempts > seen) { seen = c.state().attempts; times.push(ww.clock.now()); }
            ww.settle(function () { step(left - 1); });
          }(30));
        });
      },
      then(function () {
        var pauses = [];
        for (var i = 1; i < times.length; i += 1) { pauses.push(Math.round((times[i] - times[i - 1]) / 1000)); }
        var text = pauses.join();
        check(/^2,4,8,16,32,64,128,256,300,300/.test(text), 'pauses in seconds: ' + text);
        check(c.state().state === 'off' && c.state().questions === 0, 'state ' + c.state().state);
      })
    ];
  });

  add('token, TV silent behind a dead request', function (w) {
    var dead;
    return [
      function (ww, next) {
        dead = tls.connect({ host: '127.0.0.1', port: ww.tv.port, rejectUnauthorized: false }, function () {
          dead.write('GET /api/v2/channels/samsung.remote.control?name=ZGVhZA== HTTP/1.1\r\nUpgrade: websocket\r\n\r\n');
          ww.settle(function () { dead.destroy(); ww.settle(next); });
        });
      },
      then(function () { w.tv.tokens.push('55550002'); w.otherQuestions = 1; c = w.client('55550002'); }),
      after(10000),
      then(function () { check(w.tv.open === 1 && w.tv.requests.length === 2, 'open ' + w.tv.open); }),
      after(86400000),
      then(function () {
        check(w.tv.requests.length === 2, 'token requests met with silence: ' + (w.tv.requests.length - 1) + ', expected 1');
        check(c.state().state === 'silent' && w.tv.open === 0, 'state ' + c.state().state);
        check(w.saved.length === 0, 'the token was dropped on silence');
        w.tv.restart(false);
        check(c.ask() === true, 'ask() after the TV restart');
      }),
      after(200),
      then(function () { check(c.state().state === 'ready', 'state ' + c.state().state); w.asksWithoutQuestion = 1; })
    ];
  });

  add('refused token', function (w) {
    return [
      then(function () { c = w.client('99999999'); }),
      after(200),
      then(function () {
        check(c.state().state === 'refused', 'state ' + c.state().state);
        check(w.saved.length === 1 && w.saved[0] === '', 'the refused token is still kept');
      }),
      after(3600000),
      then(function () { check(w.tv.requests.length === 1 && w.tv.questions === 0, 'retried a refused token'); }),
      allowed(w, get),
      then(function () { check(c.state().state === 'ready' && w.tv.requests[1].token === null, 'state ' + c.state().state); })
    ];
  });

  /* Not seen on the TV: it may ask again for a token it forgot. Then 1 question comes with no
     ask(), and no more. */
  add('token forgotten, TV asks', function (w) {
    return [
      then(function () { w.tv.badToken = 'asks'; c = w.client('99999999'); }),
      after(86400000),
      then(function () {
        check(w.tv.questions === 1, 'questions with no ask(): ' + w.tv.questions);
        check(c.state().state === 'silent' && w.tv.open === 0, 'state ' + c.state().state);
        w.unasked = w.tv.questions;
      })
    ];
  });

  add('service stops answering', function (w) {
    var before;
    return [
      then(function () { w.tv.tokens.push('55550003'); c = w.client('55550003'); }),
      after(200),
      then(function () { before = c.state().attempts; w.tv.stuck = true; w.tv.drop(); }),
      after(86400000),
      then(function () {
        check(c.state().attempts - before === 1 && c.state().state === 'silent', 'silent token attempts ' + (c.state().attempts - before) + ', state ' + c.state().state);
        check(w.tv.open === 0, 'a connection left open');
        w.tv.restart(false);
        c.ask();
      }),
      after(200),
      then(function () { check(c.state().state === 'ready', 'state after the restart ' + c.state().state); w.asksWithoutQuestion = 1; })
    ];
  });

  add('token, hang-up before ready, for ever', function (w) {
    var hang = function (connection) { connection.socket.destroy(); };
    var at = function () { return w.tv.requests.map(function (r) { return r.at; }); };
    return [
      then(function () { w.tv.tokens.push('55550004'); w.tv.garbage = hang; c = w.client('55550004'); }),
      after(3600000),
      then(function () {
        var t = at();
        check(t.length === 3, 'token requests hung up on in an hour: ' + t.length);
        check(t.every(function (u, i) { return i === 0 || u - t[i - 1] >= 60000; }), 'under 60 s apart: ' + t.join());
        check(c.state().state === 'off' && w.saved.length === 0, 'state ' + c.state().state);
        w.tv.garbage = null;
        check(c.ask() === true, 'ask() not taken');
      }),
      after(200),
      then(function () {
        check(c.state().state === 'ready', 'state after ask() ' + c.state().state);
        /* a ready link starts the count again */
        w.tv.garbage = hang;
        w.tv.drop();
      }),
      after(3600000),
      then(function () { check(at().length === 7, 'requests after a ready link was lost: ' + (at().length - 4) + ', expected 3'); w.asksWithoutQuestion = 1; })
    ];
  });

  add('TV off for an hour, then on', function (w) {
    return [
      then(function () { w.tv.tokens.push('55550005'); c = w.client('55550005'); }),
      after(200),
      then(function () { w.tv.off(); }),
      after(3600000),
      then(function () { check(c.state().state === 'off' && w.tv.requests.length === 1, 'state ' + c.state().state); }),
      function (ww, next) { ww.tv.on(next); },
      after(301000),
      then(function () { check(c.state().state === 'ready' && w.tv.requests.length === 2 && c.state().asks === 0, 'not back without ask(): ' + c.state().state); })
    ];
  });

  add('keys pressed before permission', function (w) {
    return [
      then(function () { c = w.client(''); c.key('mute'); }),
      after(5000),
      then(function () { c.key('left'); c.key('home'); c.ask(); c.key('down'); }),
      after(2000),
      then(function () { c.key('up'); w.tv.allow(); }),
      after(3400),
      then(function () {
        var got = w.tv.keys.map(function (k) { return k.key; }).join();
        check(got === 'KEY_HOME', 'sent after permission: ' + got);
      })
    ];
  });

  add('causing key over 60 s old', function (w) {
    return [
      then(function () { c = w.client(''); c.key('home'); c.ask(); }),
      after(61000),
      then(function () { w.tv.allow(); }),
      after(3400),
      then(function () { check(c.state().state === 'ready' && w.tv.keys.length === 0, 'a stale key acted: ' + w.tv.keys.length); })
    ];
  });

  add('100 keys in a second', function (w) {
    var steps = [then(function () { c = w.client(''); }), allowed(w, get)];
    steps.push(then(function () {
      for (var i = 0; i < 100; i += 1) { c.key(i === 20 ? 'home' : (i === 99 ? 'right' : (i < 50 ? 'left' : 'up'))); }
    }));
    steps.push(after(5000));
    steps.push(then(function () {
      var got = w.tv.keys.map(function (k) { return k.key; });
      check(got.length === 30, 'keys of 100 at once: ' + got.length + ', expected 30');
      check(got.indexOf('KEY_HOME') >= 0, 'the home press was dropped for moves');
      check(got[got.length - 1] === 'KEY_RIGHT', 'the newest move was dropped');
      w.tv.keys.length = 0;
    }));
    /* and spread over one second, one each 10 ms */
    for (var j = 0; j < 100; j += 1) {
      steps.push(function (ww, next) {
        /* every key sent arrives before the clock moves on, so its arrival time is its own */
        function arrived(then_) {
          var tries = 0;
          (function look() {
            if (ww.tv.keys.length >= c.state().sent - 30 || tries > 1000) { then_(); return; }
            tries += 1;
            setTimeout(look, 2);
          }());
        }
        c.key('down');
        arrived(function () {
          ww.clock.moveTo(ww.clock.now() + 10);
          var t;
          while ((t = ww.clock.next(ww.clock.now()))) { ww.clock.fire(t); }
          arrived(next);
        });
      });
    }
    steps.push(after(5000));
    steps.push(then(function () {
      var at = w.tv.keys.map(function (k) { return k.at; });
      var most = 0;
      at.forEach(function (t) { most = Math.max(most, at.filter(function (u) { return u >= t && u < t + 1000; }).length); });
      check(at.length >= 15 && at.length <= 45, 'keys of 100 in a second: ' + at.length);
      check(most <= 15, 'keys within one second at the TV: ' + most);
    }));
    return steps;
  });

  add('keys over one link are paced', function (w) {
    var sent = [];
    var steps = [then(function () { c = w.client(''); }), allowed(w, get), then(function () { sent = []; })];
    for (var i = 0; i < 40; i += 1) {
      steps.push(function (ww, next) {
        var before = c.state().sent;
        c.key('volup');
        ww.clock.moveTo(ww.clock.now() + 25);
        var t;
        while ((t = ww.clock.next(ww.clock.now()))) { ww.clock.fire(t); }
        for (var k = before; k < c.state().sent; k += 1) { sent.push(ww.clock.now()); }
        setImmediate(next);
      });
    }
    steps.push(then(function () {
      var most = 0;
      sent.forEach(function (t) { most = Math.max(most, sent.filter(function (u) { return u >= t && u < t + 950; }).length); });
      check(sent.length >= 15 && most <= 15, 'sent within one second: ' + most + ' of ' + sent.length);
    }));
    return steps;
  });

  add('two addresses, the first dead', function (w) {
    return [
      then(function () { c = w.client('', { hosts: ['::1', '127.0.0.1'] }); }),
      allowed(w, get),
      then(function () { check(c.state().state === 'ready' && w.tv.requests.length === 1, 'state ' + c.state().state); })
    ];
  });

  var answers = {
    'bytes that are no HTTP': function (s) { s.write(crypto.randomBytes(3000)); },
    'an endless header': function (s) { s.write(new Buffer(new Array(20000).join('a'))); },
    'HTTP 500': function (s) { s.end('HTTP/1.1 500 no\r\n\r\n'); },
    'a reset': function (s) { s.destroy(); },
    'garbage frames': function (s) { s.write('HTTP/1.1 101 x\r\n\r\n'); s.write(crypto.randomBytes(5000)); },
    'half a frame, then a hang-up': function (s) { s.write('HTTP/1.1 101 x\r\n\r\n'); s.write(new Buffer([129, 100, 1, 2])); s.end(); },
    'a huge length': function (s) { s.write('HTTP/1.1 101 x\r\n\r\n'); s.write(new Buffer([129, 127, 255, 255, 255, 255, 255, 255, 255, 255])); },
    'texts that are no messages': function (s) {
      s.write('HTTP/1.1 101 x\r\n\r\n');
      ['{', 'null', '7', '[]', '{"event":7}', '{"data":null}'].forEach(function (t) { s.write(Buffer.concat([new Buffer([129, t.length]), new Buffer(t)])); });
      s.end();
    }
  };
  Object.keys(answers).forEach(function (name) {
    add('garbage: ' + name, function (w) {
      return [
        then(function () { w.tv.garbage = function (connection) { answers[name](connection.socket); }; c = w.client(''); c.ask(); }),
        after(400000),
        then(function () {
          check(c.state().state === 'off' || c.state().state === 'silent', 'state ' + c.state().state);
          check(w.tv.requests.length === 1 && w.tv.open === 0, 'requests ' + w.tv.requests.length + ', open ' + w.tv.open);
          w.tv.questions = 1;   /* this TV answers rubbish: count the request as the question */
        })
      ];
    });
  });

  add('garbage: a token with a line break', function (w) {
    return [
      then(function () {
        var text = JSON.stringify({ event: 'ms.channel.connect', data: { token: '1\r\nX: y' } });
        w.tv.garbage = function (connection) {
          connection.socket.write('HTTP/1.1 101 x\r\n\r\n');
          connection.socket.write(Buffer.concat([new Buffer([129, text.length]), new Buffer(text)]));
        };
        c = w.client('');
        c.ask();
      }),
      after(1000),
      then(function () { check(c.state().state === 'ready' && w.saved.length === 0, 'the token was taken'); w.tv.questions = 1; })
    ];
  });

  add('garbage: no TV, plain TCP, bad address, failing callbacks', function (w) {
    var plain;
    var others;
    return [
      function (ww, next) {
        plain = net.createServer(function (s) { s.on('error', function () {}); s.end(crypto.randomBytes(200)); });
        plain.listen(0, '127.0.0.1', next);
      },
      then(function () {
        var broken = function () { throw new Error('callback'); };
        others = [
          w.client('', { port: plain.address().port }),
          w.client('', { hosts: ['nowhere.invalid'] }),
          w.client('', { port: 1 }),
          w.client('', { port: 700000 }),
          w.client('', { port: 1, loadToken: broken, saveToken: broken, changed: broken })
        ];
        others.forEach(function (o) { o.ask(); o.key('home'); });
      }),
      after(1000),
      function (ww, next) { setTimeout(next, 500); },
      after(1000),
      then(function () {
        check(others.map(function (o) { return o.state().state; }).join() === 'off,off,off,off,off', 'states ' + others.map(function (o) { return o.state().state; }).join());
        check(others.every(function (o) { return o.state().questions === 0 || o === others[0]; }), 'a question counted with no TV');
        plain.close();
      })
    ];
  });

  /* ---- two addresses. 127.0.0.1 is the first one (loop); ::1 stands for the TV's own address, with its
     own stand-in on the same port. ---- */
  function closes(connection) { connection.socket.destroy(); }
  function quietly(connection) { connection.socket.write('HTTP/1.1 101 x\r\n\r\n'); connection.socket.end(new Buffer([136, 0])); }
  /* how: 'refuses', 'closes', 'answers' or a function (connection) */
  function set(tv, how, next) {
    if (how === 'refuses') { tv.off(); setTimeout(next, 30); return; }
    if (how !== 'answers') { tv.garbage = how === 'closes' ? closes : how; }
    next();
  }
  function two(name, loop, own, more) {
    add(name, function (w) {
      function sum(k) { return w.tv[k].length + w.own[k].length; }
      return [
        function (ww, next) {
          standIn.create({ clock: ww.clock, address: '::1', port: ww.tv.port }, function (tv) {
            w.own = tv;
            set(w.tv, loop, function () { set(w.own, own, next); });
          });
        },
        then(function () {
          c = w.client('', { hosts: ['127.0.0.1', '::1'] });
          w.asksWithoutQuestion = 0;
          c.key('home');
          c.ask();
          check(c.ask() === false, 'a second ask() was taken');
        }),
        more(w, sum),
        then(function () {
          check(w.own.maxOpen <= 1 && w.tv.open + w.own.open <= 1, 'connections at once');
          w.asksWithoutQuestion = 1 - w.tv.questions;
          allTokens = allTokens.concat(w.own.tokens);
          w.clients.forEach(function (o) { o.stop(); });
          w.own.close(function () {});
        })
      ];
    });
  }
  function said(s) {
    return (s.why || []).map(function (y) {
      return [y.address, y.got].concat(y.events.length ? y.events.join('+') : []).concat(y.error ? y.error : []).join(' ');
    }).join(', ');
  }
  function ownAsks(w) {
    return [
      after(2000),
      then(function () { check(w.own.question() && w.own.questions === 1, 'no question at the own address'); w.own.allow(); }),
      after(3400),
      then(function () {
        check(c.state().state === 'ready', 'state ' + c.state().state);
        check(w.own.keys.length === 1 && w.own.keys[0].key === 'KEY_HOME', 'the key that caused the question: ' + w.own.keys.length);
        check(w.states.map(function (s) { return s.state; }).join() === 'asking,ready', 'states ' + w.states.map(function (s) { return s.state; }).join());
      })
    ];
  }
  two('two addresses: loop refuses, own answers', 'refuses', 'answers', function (w) {
    return [ownAsks(w), then(function () {
      check(said(c.state()) === 'loop nothing ECONNREFUSED, own answered ms.remote.touchDisable+ms.channel.connect', 'why: ' + said(c.state()));
    })];
  });
  two('two addresses: loop accepts and closes, own answers', 'closes', 'answers', function (w) {
    return [ownAsks(w), then(function () {
      check(w.tv.requests.length === 1 && w.own.requests.length === 1, 'requests ' + w.tv.requests.length + ' and ' + w.own.requests.length);
      check(/^loop sent (ECONNRESET|closed), own answered ms.remote.touchDisable\+ms.channel.connect$/.test(said(c.state())), 'why: ' + said(c.state()));
      var whys = c.state().why || [];
      var text = JSON.stringify(whys);
      check(!/127|::1/.test(text) && text.indexOf(w.own.tokens[0]) < 0, 'an address or the token in why');
      check(whys.length === 2 && whys.every(function (y) { return typeof y.ms === 'number' && y.ms >= 0; }), 'no time in why');
    })];
  });
  two('two addresses: loop upgrades, then a close frame, own answers', quietly, 'answers', function (w) {
    return [ownAsks(w), then(function () { check(/^loop upgraded closed, own answered/.test(said(c.state())), 'why: ' + said(c.state())); })];
  });
  two('two addresses: loop and own both close: one more round 3 s later, then off', 'closes', 'closes', function (w, sum) {
    return [
      after(2900),
      then(function () {
        check(sum('requests') === 2 && c.state().state === 'asking', 'before 3 s: requests ' + sum('requests') + ', ' + c.state().state);
        check(c.ask() === false && c.key('left') === false, 'ask() or a key taken between the rounds');
      }),
      after(200),
      then(function () {
        var last = w.states[w.states.length - 1];
        check(sum('requests') === 4 && c.state().state === 'off', 'after 3 s: requests ' + sum('requests') + ', ' + c.state().state);
        check(/^(loop sent \w+, own sent \w+(, |$)){2}$/.test(said(last)), 'why told: ' + said(last));
        check(c.ask() === false, 'ask() under 60 s after the end');
      }),
      after(3600000),
      then(function () { check(sum('requests') === 4, 'asked again by itself: ' + sum('requests')); })
    ];
  });
  two('two addresses: loop closes, own refuses: one more round, then off', 'closes', 'refuses', function (w, sum) {
    return [
      after(3600000),
      then(function () {
        check(sum('requests') === 2 && c.state().state === 'off', 'requests ' + sum('requests') + ', ' + c.state().state);
        check(/^(loop sent \w+, own nothing ECONNREFUSED(, |$)){2}$/.test(said(c.state())), 'why: ' + said(c.state()));
      })
    ];
  });
  two('two addresses: both refuse: off at once, nothing sent', 'refuses', 'refuses', function (w, sum) {
    return [
      then(function () { check(c.state().state === 'off' && said(c.state()) === 'loop nothing ECONNREFUSED, own nothing ECONNREFUSED', c.state().state + ': ' + said(c.state())); }),
      after(3600000),
      then(function () { check(sum('requests') === 0 && c.state().attempts === 2, 'attempts ' + c.state().attempts); })
    ];
  });
  two('two addresses: loop hangs up 2 s after the request: the own address is not tried', 'answers', 'answers', function (w, sum) {
    return [
      after(2000),
      then(function () { w.tv.drop(); }),
      after(3600000),
      then(function () { check(sum('requests') === 1 && c.state().state === 'off', 'requests ' + sum('requests') + ', ' + c.state().state); })
    ];
  });
  two('two addresses: loop hangs up at once after an event: the own address is not tried', function (connection) {
    var text = JSON.stringify({ event: 'ms.channel.clientConnect' });
    connection.socket.write('HTTP/1.1 101 x\r\n\r\n');
    connection.socket.end(Buffer.concat([new Buffer([129, text.length]), new Buffer(text)]));
  }, 'answers', function (w, sum) {
    return [
      after(3600000),
      then(function () {
        check(sum('requests') === 1 && c.state().state === 'off', 'requests ' + sum('requests') + ', ' + c.state().state);
        check(/^loop answered ms.channel.clientConnect/.test(said(c.state())), 'why: ' + said(c.state()));
      })
    ];
  });
  two('two addresses: loop says no: the own address is not tried', 'answers', 'answers', function (w, sum) {
    return [
      after(2000),
      then(function () { w.tv.deny(); }),
      after(3600000),
      then(function () {
        check(sum('requests') === 1 && c.state().state === 'refused', 'requests ' + sum('requests') + ', ' + c.state().state);
        check(said(c.state()).indexOf('loop answered ms.channel.unauthorized') === 0, 'why: ' + said(c.state()));
      })
    ];
  });

  /* ---- a start with a kept token, two addresses. mark: the clock at the start. ---- */
  function keptStart(name, loop, own, more) {
    add('two addresses, a kept token: ' + name, function (w) {
      function sum(k) { return w.tv[k].length + w.own[k].length; }
      return [
        function (ww, next) {
          standIn.create({ clock: ww.clock, address: '::1', port: ww.tv.port }, function (tv) {
            w.own = tv;
            set(w.tv, loop, function () { set(w.own, own, next); });
          });
        },
        then(function () { c = w.client('10000001', { hosts: ['127.0.0.1', '::1'] }); }),
        more(w, sum),
        then(function () {
          check(w.own.maxOpen <= 1 && w.tv.open + w.own.open <= 1, 'connections at once');
          w.unasked = w.tv.questions;
          w.clients.forEach(function (o) { o.stop(); });
          w.own.close(function () {});
        })
      ];
    });
  }
  keptStart('loop closes, own knows it: ready at once', 'closes', 'answers', function (w) {
    return [
      then(function () { w.own.tokens.push('10000001'); }),
      after(1000),
      then(function () {
        check(c.state().state === 'ready' && c.key('home') === true, 'state 1 s after the start: ' + c.state().state);
        check(w.tv.requests.length === 1 && w.own.requests.length === 1 && w.own.questions === 0, 'requests ' + w.tv.requests.length + ' and ' + w.own.requests.length + ', questions ' + w.own.questions);
        check(/^loop sent \w+, own answered/.test(said(c.state())), 'why: ' + said(c.state()));
        check(w.saved.length === 0, 'the token was saved again or lost');
      }),
      after(3600000),
      then(function () { check(w.own.keys.length === 1 && w.tv.requests.length + w.own.requests.length === 2, 'keys ' + w.own.keys.length); })
    ];
  });
  keptStart('both close: each asked once at once, then only the slow tries, 3 requests in all', 'closes', 'closes', function (w, sum) {
    return [
      after(1000),
      then(function () {
        check(w.tv.requests.length === 1 && w.own.requests.length === 1 && c.state().state === 'off', 'after 1 s: ' + w.tv.requests.length + ' and ' + w.own.requests.length + ', ' + c.state().state);
      }),
      after(58000),
      then(function () { check(sum('requests') === 2, 'before 60 s: ' + sum('requests')); }),
      after(3600000),
      then(function () { check(sum('requests') === 3 && w.saved.length === 0, 'in an hour: ' + sum('requests')); })
    ];
  });
  keptStart('loop closes, own forgot it and asks: one request each, one question', 'closes', 'answers', function (w) {
    return [
      then(function () { w.own.badToken = 'asks'; }),
      after(1000),
      then(function () { check(w.own.questions === 1, 'questions ' + w.own.questions); }),
      after(3600000),
      then(function () { check(w.tv.requests.length === 1 && w.own.requests.length === 1 && w.own.questions === 1 && c.state().state === 'silent', 'requests ' + w.tv.requests.length + ' and ' + w.own.requests.length + ', questions ' + w.own.questions + ', ' + c.state().state); })
    ];
  });
  keptStart('loop closes, own refuses: no second request under 60 s', 'closes', 'refuses', function (w, sum) {
    return [
      after(59000),
      then(function () { check(sum('requests') === 1 && c.state().attempts === 2, 'requests ' + sum('requests') + ', attempts ' + c.state().attempts); }),
      after(3600000),
      then(function () { check(sum('requests') <= 3, 'in an hour: ' + sum('requests')); })
    ];
  });
  keptStart('one pass for each start: a link that broke later and is closed at once waits', 'closes', 'answers', function (w, sum) {
    return [
      then(function () { w.own.tokens.push('10000001'); }),
      after(1000),
      then(function () { check(c.state().state === 'ready', 'state ' + c.state().state); w.own.garbage = closes; w.own.drop(); }),
      after(30000),
      then(function () { check(sum('requests') === 3, 'requests under 60 s after it broke: ' + sum('requests')); })
    ];
  });

  keptStart('loop knows it, breaks later and is closed at once: the own address is not asked under 60 s', 'answers', 'answers', function (w, sum) {
    return [
      then(function () { w.tv.tokens.push('10000001'); }),
      after(1000),
      then(function () { check(c.state().state === 'ready', 'state ' + c.state().state); w.tv.garbage = closes; w.tv.drop(); }),
      after(30000),
      then(function () { check(w.tv.requests.length === 2 && w.own.requests.length === 0, 'requests ' + w.tv.requests.length + ' and ' + w.own.requests.length); })
    ];
  });

  return list;
}

function runCase(entry, done) {
  var clock = makeClock();
  current = entry.name;
  standIn.create({ clock: clock }, function (tv) {
    var w = new World(tv, clock);
    var began = failures.length;
    series(entry.build(w), w, function () {
      var asks = w.clients.reduce(function (n, c) { return n + (c.state().asks || 0); }, 0);
      var ours = tv.questions - (w.otherQuestions || 0);
      if (!/^garbage: no TV/.test(entry.name)) {
        var expected = asks - (w.asksWithoutQuestion || 0) + (w.unasked || 0);
        check(ours === expected, 'questions ' + ours + ' for ' + asks + ' ask()');
        check(asks > 0 || ours === (w.unasked || 0), 'a question with no ask()');
      }
      check(tv.maxOpen <= (w.otherQuestions ? 2 : 1), 'connections at once: ' + tv.maxOpen);
      allTokens = allTokens.concat(tv.tokens);
      table.push({ name: entry.name, asks: asks, questions: /^garbage: no TV/.test(entry.name) ? 0 : ours, requests: tv.requests.length, ok: failures.length === began });
      w.clients.forEach(function (c) { c.stop(); });
      tv.close(function () {});
      setTimeout(done, 20);
    });
  });
}

var started = Date.now();
function watch() { return setTimeout(function () { console.log('FAIL: over 55 s, in ' + current); process.exit(1); }, 55000); }
var watchdog = watch();
var twoStarted = false;
var list = cases();
(function next(i) {
  if (i < list.length) {
    /* The cases with two addresses have 55 s of their own. */
    if (!twoStarted && /^two addresses: /.test(list[i].name)) { twoStarted = true; clearTimeout(watchdog); watchdog = watch(); }
    runCase(list[i], function () { next(i + 1); });
    return;
  }
  clearTimeout(watchdog);
  current = 'whole run';
  check(thrown.length === 0, 'thrown: ' + thrown.join('; '));
  var all = printed.join('');
  check(allTokens.every(function (t) { return all.indexOf(t) < 0; }), 'a token was printed');
  console.log('\ncase | ask() | questions | requests | result');
  table.forEach(function (r) { console.log([r.name, r.asks, r.questions, r.requests, r.ok ? 'ok' : 'FAIL'].join(' | ')); });
  console.log('\n' + table.filter(function (r) { return r.ok; }).length + ' of ' + table.length + ' cases ok, ' + failures.length + ' failed checks, ' + ((Date.now() - started) / 1000).toFixed(1) + ' s');
  process.exit(failures.length ? 1 : 0);
}(0));
