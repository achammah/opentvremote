/* lib/applink.js against docs/page.md, with raw requests on a free port of
   127.0.0.1. Runs on Node 4.4.3 and 24; about 45 s (one check waits the
   contract's real 20 s). PAIR_ROOT points at another copy; an argument runs only the tests whose name holds it. */
var net = require('net');
var rig = require('./rig.js');
var applink = rig.lib('applink.js');
var check = rig.check;
var wait = rig.wait;
var TOKEN = 'a-token-of-the-package';

function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

/* A link on a free port, with what it told: states and fronts. */
function opened(more) {
  var w = { states: [], fronts: [], fails: [] };
  var opts = { token: TOKEN, state: function (f) { w.states.push(f); }, front: function (is) { w.fronts.push(is); },
    fail: function (where, e) { w.fails.push(where + ': ' + (e.code || e.message)); } };
  Object.keys(more || {}).forEach(function (k) { opts[k] = more[k]; });
  return rig.freePort().then(function (port) {
    if (!opts.port) { opts.port = port; }
    w.port = opts.port;
    w.link = applink.create(opts);
    w.link.start();
    w.get = function (boot, after) { return rig.ask(w.port, 'GET', '/events?token=' + TOKEN + '&boot=' + boot + '&after=' + after); };
    w.events = function (after) { return w.get(w.boot, after).then(function (r) { return JSON.parse(r.body); }); };
    w.post = function (fields) { return rig.ask(w.port, 'POST', '/state?token=' + TOKEN, typeof fields === 'string' ? fields : JSON.stringify(fields)); };
    /* The page's first request: it learns boot and last. */
    w.join = function () {
      return w.get('', 0).then(function (r) {
        var said = JSON.parse(r.body);
        w.boot = said.boot;
        w.last = said.last;
        return said;
      });
    };
    return rig.until(function () { return w.link.info.listening || w.link.info.error; }, 3000).then(function () { return w; });
  });
}
function kinds(said) { return said.events.map(function (e) { return e.type + (e.dir || e.name || e.text || e.x || ''); }).join(' '); }

var tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test('it listens on 127.0.0.1 only', function (name) {
  return opened().then(function (w) {
    var at = w.link.info.listening || {};
    w.link.stop();
    check(name, at.address === '127.0.0.1' && at.port === w.port, at.address);
  });
});

test('a missing, wrong, empty or doubled token gets 403 with no body, on every path', function (name) {
  return opened().then(function (w) {
    var tries = [];
    ['', '?token=', '?token=wrong', '?token=' + TOKEN + 'x', '?token=' + TOKEN + '&token=' + TOKEN, '?Token=' + TOKEN].forEach(function (q) {
      tries.push(['GET', '/events' + q], ['POST', '/state' + q], ['GET', '/other' + q]);
    });
    return Promise.all(tries.map(function (t) { return rig.ask(w.port, t[0], t[1], t[0] === 'POST' ? '{"front":true}' : undefined); })).then(function (all) {
      var bad = all.filter(function (r) { return r.status !== 403 || r.body !== '' || r.headers['access-control-allow-origin'] !== '*'; });
      w.link.stop();
      check(name, all.length === 18 && bad.length === 0 && w.states.length === 0, (all.length - bad.length) + ' of ' + all.length + ' refused so');
    });
  });
});

test('without an app token nothing listens', function (name) {
  return opened({ token: '' }).then(function (w) {
    return rig.ask(w.port, 'GET', '/events?token=').then(function (r) {
      check(name, r.status === 0 && r.error === 'ECONNREFUSED' && w.link.info.error === 'no app token', r.error);
    });
  });
});

test('a page that starts is answered at once with boot and last, then gets events from there', function (name) {
  return opened().then(function (w) {
    w.link.push({ type: 'press', name: 'ok' });
    var t0 = rig.now();
    return w.join().then(function (said) {
      var took = rig.now() - t0;
      var asked = w.events(said.last);
      return wait(150).then(function () {
        w.link.push({ type: 'press', name: 'back' });
        return asked;
      }).then(function (next) {
        w.link.stop();
        check(name, took < 500 && /^[0-9a-f]{16}$/.test(said.boot) && said.last === 1 && said.events.length === 0 &&
          next.boot === said.boot && next.last === 2 && same(next.events, [{ type: 'press', name: 'back', n: 2 }]), JSON.stringify(next));
      });
    });
  });
});

test('replies carry Access-Control-Allow-Origin, POST answers {"ok":true}', function (name) {
  return opened().then(function (w) {
    return Promise.all([w.get('', 0), w.post({ front: true })]).then(function (r) {
      w.link.stop();
      check(name, r[0].headers['access-control-allow-origin'] === '*' && r[1].headers['access-control-allow-origin'] === '*' &&
        r[1].status === 200 && r[1].body === '{"ok":true}', r[1].status + ' ' + r[1].body);
    });
  });
});

test('a request with nothing to tell is held 20 s, then answered empty', function (name) {
  return opened().then(function (w) {
    return w.join().then(function (said) {
      var t0 = rig.now();
      return w.events(said.last).then(function (next) {
        var took = rig.now() - t0;
        w.link.stop();
        check(name, took > 19000 && took < 21500 && next.events.length === 0 && next.last === said.last, Math.round(took) + ' ms');
      });
    });
  });
});

test('a newer request ends the older with an empty list, and gets the events', function (name) {
  return opened().then(function (w) {
    return w.join().then(function (said) {
      var older = w.events(said.last);
      return wait(100).then(function () {
        var newer = w.events(said.last);
        return older.then(function (o) {
          w.link.push({ type: 'press', name: 'ok' });
          return newer.then(function (n) {
            w.link.stop();
            check(name, o.events.length === 0 && o.last === said.last && kinds(n) === 'pressok', 'older ' + o.events.length + ', newer ' + kinds(n));
          });
        });
      });
    });
  });
});

test('an event not collected in 2 s is never delivered; one under 2 s old is', function (name) {
  return opened().then(function (w) {
    return w.join().then(function (said) {
      w.link.push({ type: 'press', name: 'old' });
      return wait(1300).then(function () {
        w.link.push({ type: 'press', name: 'young' });
        return wait(900);
      }).then(function () { return w.events(said.last); }).then(function (next) {
        w.link.stop();
        check(name, kinds(next) === 'pressyoung' && next.last === said.last + 2, kinds(next));
      });
    });
  });
});

test('of the text only the newest is kept, and it stays longer than 2 s', function (name) {
  return opened().then(function (w) {
    return w.join().then(function (said) {
      ['a', 'ab', 'abc'].forEach(function (t) { w.link.push({ type: 'text', text: t }); });
      return wait(2300).then(function () { return w.events(said.last); }).then(function (next) {
        w.link.stop();
        check(name, kinds(next) === 'textabc', kinds(next));
      });
    });
  });
});

test('of the lean only the newest waits', function (name) {
  return opened().then(function (w) {
    return w.join().then(function (said) {
      [0.1, 0.2, 0.3].forEach(function (x) { w.link.push({ type: 'lean', x: x, y: 0 }); });
      return w.events(said.last).then(function (next) {
        w.link.stop();
        check(name, kinds(next) === 'lean0.3', kinds(next));
      });
    });
  });
});

test('events whose reply was lost are sent again; those the page has are not', function (name) {
  return opened().then(function (w) {
    return w.join().then(function (said) {
      w.link.push({ type: 'press', name: 'ok' });
      return w.events(said.last).then(function () { return w.events(said.last); }).then(function (again) {
        w.link.push({ type: 'press', name: 'back' });
        return w.events(again.last).then(function (next) {
          w.link.stop();
          check(name, kinds(again) === 'pressok' && kinds(next) === 'pressback' && w.link.collected() === again.last, kinds(again) + ', then ' + kinds(next));
        });
      });
    });
  });
});

/* Addition 1 of the contract: code, tvkeys and settings are states. */
function states(said) { return said.events.map(function (e) { return e.type + ':' + (e.type === 'code' ? e.code : e.type === 'tvkeys' ? e.state : e.type === 'settings' ? e.speed : ''); }).join(' '); }
function pushStates(link) {
  link.push({ type: 'code', code: '1234' });
  link.push({ type: 'tvkeys', state: 'idle' });
  link.push({ type: 'settings', speed: 1.35 });
}

test('code, permission and speed are told to a page that starts, whatever their age', function (name) {
  return opened().then(function (w) {
    pushStates(w.link);
    return wait(2200).then(w.join).then(function (said) { return w.events(said.last); }).then(function (first) {
      w.link.stop();
      check(name, states(first) === 'code:1234 tvkeys:idle settings:1.35', states(first));
    });
  });
});

test('a state stays longer than 2 s, the newest of each only; a press beside it does not', function (name) {
  return opened().then(function (w) {
    return w.join().then(function (said) {
      pushStates(w.link);
      w.link.push({ type: 'press', name: 'ok' });
      w.link.push({ type: 'code', code: null });
      return wait(2200).then(function () { return w.events(said.last); });
    }).then(function (later) {
      w.link.stop();
      check(name, states(later) === 'tvkeys:idle settings:1.35 code:null', states(later));
    });
  });
});

test('after each POST with front true the three states are told again; after another POST they are not', function (name) {
  return opened().then(function (w) {
    var got = [];
    pushStates(w.link);
    function after(fields, last) {
      return w.post(fields).then(function () {
        var asked = w.events(last);
        return wait(150).then(function () { w.link.push({ type: 'press', name: 'end' }); return asked; });
      }).then(function (r) { got.push(states(r)); return r.last; });
    }
    return w.join().then(function (said) { return w.events(said.last); }).then(function (r) { return after({ front: true }, r.last); }).then(function (last) {
      /* The press came after them, in a reply of its own. */
      return w.events(last);
    }).then(function (r) { return after({ front: true, video: null }, r.last); }).then(function (last) { return w.events(last); }).then(function (r) {
      return after({ front: false }, r.last);
    }).then(function (last) { return after({ video: null }, last); }).then(function () {
      w.link.stop();
      var all = 'code:1234 tvkeys:idle settings:1.35';
      check(name, same(got, [all, all, 'press:', 'press:']), got.join(' | '));
    });
  });
});

test('many presses nobody collects do not push a state or the text out', function (name) {
  return opened().then(function (w) {
    return w.join().then(function (said) {
      pushStates(w.link);
      w.link.push({ type: 'text', text: 'abc' });
      for (var i = 0; i < 200; i += 1) { w.link.push({ type: 'press', name: 'ok' }); }
      return w.events(said.last);
    }).then(function (r) {
      w.link.stop();
      var kept = r.events.filter(function (e) { return e.type !== 'press'; });
      check(name, states({ events: kept }) === 'code:1234 tvkeys:idle settings:1.35 text:' && r.events.length <= 64, r.events.length + ' events, ' + states({ events: kept }));
    });
  });
});

test('in front: only with front true and a request open or closed under 3 s ago', function (name) {
  return opened().then(function (w) {
    var seen = [];
    function see() { seen.push(w.link.inFront()); }
    return w.post({ front: true }).then(function () {
      see();                                                          /* no request yet: no */
      return w.join();
    }).then(function (said) {
      see();                                                          /* just closed: yes */
      var held = w.events(said.last);
      return wait(3300).then(function () {
        see();                                                        /* held open: yes */
        w.link.push({ type: 'press', name: 'ok' });
        return held;
      }).then(function () { return wait(2600); }).then(function () {
        see();                                                        /* closed 2.6 s ago: yes */
        return wait(700);
      }).then(function () {
        see();                                                        /* over 3 s: no */
        return w.events(w.last);
      }).then(function () {
        see();                                                        /* the page is back: yes */
        return w.post({ front: false });
      }).then(function () {
        see();                                                        /* hidden: no */
        w.link.stop();
        check(name, same(seen, [false, true, true, true, false, true, false]) && same(w.fronts, [true, false, true, false]), seen.join(' ') + '; told ' + w.fronts.join(' '));
      });
    });
  });
});

test('a page killed without a word is not in front 3 s after its connection closed', function (name) {
  return opened().then(function (w) {
    var page = rig.openPage(w.port, TOKEN, { front: true });
    return rig.until(function () { return w.link.inFront() && page.boot; }).then(function () { return wait(200); }).then(function () {
      page.kill();
      var t0 = rig.now();
      return rig.until(function () { return w.fronts[w.fronts.length - 1] === false; }, 6000).then(function () {
        var took = rig.now() - t0;
        w.link.stop();
        check(name, took > 2900 && took < 3600, Math.round(took) + ' ms');
      });
    });
  });
});

test('moves that wait are dropped when the front changes', function (name) {
  return opened().then(function (w) {
    return w.post({ front: true }).then(w.join).then(function (said) {
      w.link.push({ type: 'move', dir: 'left', glide: false });
      w.link.push({ type: 'press', name: 'ok' });
      return w.post({ front: false }).then(function () { return w.events(said.last); }).then(function (next) {
        w.link.stop();
        check(name, kinds(next) === 'pressok', kinds(next));
      });
    });
  });
});

test('what a POST leaves out is unchanged; what has the wrong kind is ignored', function (name) {
  return opened().then(function (w) {
    return w.join().then(function () { return w.post({ front: true }); }).then(function () {
      return w.post({ video: { playing: true } });
    }).then(function () {
      var stayed = w.link.inFront();
      return w.post({ front: 'no', video: 7, field: { open: 1 }, settings: { speed: 9 }, ask: 'yes' }).then(function () {
        return w.post({ field: { open: true, text: 'x' }, settings: { speed: 1.35 }, ask: true, video: null });
      }).then(function () {
        var still = w.link.inFront();
        w.link.stop();
        check(name, stayed && still && same(w.states, [{ video: { playing: true } }, { video: null, field: { open: true, text: 'x' }, speed: 1.35, ask: true }]),
          JSON.stringify(w.states));
      });
    });
  });
});

test('a body that is not a JSON object gets 400, one over 64 KB 413, and the link goes on', function (name) {
  return opened().then(function (w) {
    var long = JSON.stringify({ video: { title: new Array(70000).join('x') } });
    return Promise.all(['{', '[]', '7', '', long].map(w.post)).then(function (all) {
      return w.post({ front: true }).then(function (good) {
        w.link.stop();
        var got = all.map(function (r) { return r.status; }).join(' ');
        check(name, got === '400 400 400 400 413' && good.status === 200 && w.states.length === 0, got + ', then ' + good.status);
      });
    });
  });
});

test('a page that starts anew: what the old page told is over, what the new one told first stands', function (name) {
  return opened().then(function (w) {
    var page = rig.openPage(w.port, TOKEN, { front: true, video: { playing: true }, field: { open: true, text: 'old' } });
    return rig.until(function () { return w.link.inFront() && page.boot; }).then(function () { return wait(100); }).then(function () {
      page.kill();
      return wait(100);
    }).then(function () { return w.post({ front: true, video: { playing: false } }); }).then(w.join).then(function () {
      var newest = w.states[w.states.length - 1];
      var front = w.link.inFront();
      w.link.stop();
      check(name, front && same(newest, { field: { open: false } }), JSON.stringify(newest) + ', in front ' + front);
    });
  });
});

test('a taken port is told once and taken when it is free', function (name) {
  var other = net.createServer();
  return rig.freePort().then(function (port) {
    return new Promise(function (done) { other.listen(port, '127.0.0.1', done); }).then(function () { return opened({ port: port }); });
  }).then(function (w) {
    var said = w.link.info.error;
    return wait(5500).then(function () {
      var fails = w.fails.join();
      other.close();
      return rig.until(function () { return w.link.info.listening; }, 7000).then(function (ok) {
        return w.get('', 0).then(function (r) {
          w.link.stop();
          check(name, said === 'EADDRINUSE' && fails === 'applink port: EADDRINUSE' && ok && r.status === 200 && w.link.info.error === null, fails + '; then ' + r.status);
        });
      });
    });
  });
});

test('stop closes the port and the held request', function (name) {
  return opened().then(function (w) {
    return w.join().then(function (said) {
      var held = w.get(said.boot, said.last);
      return wait(100).then(function () { w.link.stop(); return held; }).then(function (r) {
        return w.get('', 0).then(function (next) { check(name, r.status === 0 && next.error === 'ECONNREFUSED', r.error + ', then ' + next.error); });
      });
    });
  });
});

rig.run(tests, 'applink');
