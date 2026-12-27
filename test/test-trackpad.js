'use strict';

// Checks trackpad.js against trackpad-behaviour.md. No network, no TV.
//   node test-trackpad.js [other-module.js] [--table]
// The clock is made up, so it ends at once. The swipes are made up too; the
// recordings are run as well when the folder recordings/ is there.

var fs = require('fs');
var path = require('path');

var args = process.argv.slice(2);
var showTable = args.indexOf('--table') >= 0;
var file = args.filter(function (a) { return a !== '--table'; })[0];
var trackpad = require(file ? path.resolve(file) : '../lib/trackpad.js');

var passed = 0, failed = 0;

function check(name, test) {
  var why;
  try { why = test(); } catch (e) { why = 'threw ' + (e && e.stack || e); }
  if (why) { failed += 1; console.log('FAIL ' + name + ': ' + why); }
  else { passed += 1; console.log('ok   ' + name); }
}

// ---- a clock made up ---------------------------------------------------------

function Clock() {
  var self = this, timers = [], ids = 0;
  self.t = 5000;
  self.now = function () { return self.t; };
  self.setTimeout = function (fn, ms) {
    ids += 1;
    timers.push({ id: ids, at: self.t + Math.max(1, ms || 0), fn: fn });
    return ids;
  };
  self.clearTimeout = function (id) {
    timers = timers.filter(function (x) { return x.id !== id; });
  };
  self.to = function (end) {
    var first, i;
    for (;;) {
      first = null;
      for (i = 0; i < timers.length; i += 1) {
        if (timers[i].at <= end && (!first || timers[i].at < first.at)) { first = timers[i]; }
      }
      if (!first) { break; }
      self.clearTimeout(first.id);
      self.t = Math.max(self.t, first.at);
      first.fn();
    }
    self.t = Math.max(self.t, end);
  };
}

// ---- one module on that clock ----------------------------------------------------

function Rig(options) {
  var self = this, opt = options || {}, key;
  var clock = new Clock(), all = {};
  self.clock = clock;
  self.events = [];
  self.began = 0;
  for (key in opt) { if (opt.hasOwnProperty(key)) { all[key] = opt[key]; } }
  all.setTimeout = clock.setTimeout;
  all.clearTimeout = clock.clearTimeout;
  all.now = clock.now;
  all.emit = function (e) {
    var copy = { t: clock.t }, k;
    for (k in e) { if (e.hasOwnProperty(k)) { copy[k] = e[k]; } }
    self.events.push(copy);
  };
  all.began = function () {
    self.began += 1;
    self.events.push({ t: clock.t, type: 'began' });
    if (opt.onBegan) { opt.onBegan(self.pad); }
  };
  self.pad = trackpad.create(all);
}
// Messages come at the finger's own pace, at given times, or all together.
Rig.prototype.play = function (messages, how) {
  var self = this, start = self.clock.t, h = how || {}, t0 = messages.length ? messages[0].ms : 0;
  messages.forEach(function (m, i) {
    if (!h.together) { self.clock.to(start + (h.arrivals ? h.arrivals[i] : m.ms - t0)); }
    self.send(m);
  });
  self.liftedAt = self.clock.t;
  return self;
};
Rig.prototype.send = function (m) {
  this.pad.touch({ _cx: m.x, _cy: m.y, _tPh: m.phase, _ns: m.ns });
  return this;
};
Rig.prototype.wait = function (ms) { this.clock.to(this.clock.t + ms); return this; };
Rig.prototype.tap = function (id, ms) {
  this.pad.button({ _hidC: id, _hBtS: 1 });
  this.wait(ms === undefined ? 80 : ms);
  this.pad.button({ _hidC: id, _hBtS: 2 });
  return this;
};
Rig.prototype.of = function (type) {
  return this.events.filter(function (e) { return e.type === type; });
};
Rig.prototype.moves = function () { return this.of('move'); };
Rig.prototype.glides = function () { return this.moves().filter(function (e) { return e.glide; }); };
Rig.prototype.finger = function () { return this.moves().filter(function (e) { return !e.glide; }); };

function steps(list) {
  return list.map(function (e) { return e.dir + (e.glide ? '*' : ''); }).join(' ');
}
function buttons(rig) {
  return rig.events.filter(function (e) {
    return e.type === 'press' || e.type === 'hold' || e.type === 'double';
  }).map(function (e) { return e.type + ' ' + e.name; }).join(', ');
}
function only(list, dir) { return list.every(function (e) { return e.dir === dir; }); }
function gaps(list) {
  return list.slice(1).map(function (e, i) { return e.t - list[i].t; });
}
function same(a, b, what) {
  return a === b ? '' : (what || 'got') + ' "' + a + '", wanted "' + b + '"';
}
function mostInASecond(list) {
  var most = 0;
  list.forEach(function (e) {
    most = Math.max(most, list.filter(function (o) { return o.t >= e.t && o.t < e.t + 1000; }).length);
  });
  return most;
}

// ---- swipes made up ------------------------------------------------------------------

var EVERY = 16;
var clockOfPhone = 1000;

function message(x, y, phase, ms) {
  return { x: x, y: y, phase: phase, ms: ms, ns: ms * 1e6 };
}
// legs: [travel x, travel y, duration], each at an even speed. A leg with a
// fourth value 'slowing' comes smoothly to rest.
function swipe(x, y, legs, start) {
  var ms = start === undefined ? (clockOfPhone += 20000) : start;
  var out = [message(x, y, 1, ms)];
  legs.forEach(function (leg) {
    var n = Math.max(1, Math.round(leg[2] / EVERY)), i, part;
    for (i = 1; i <= n; i += 1) {
      part = i / n;
      if (leg[3] === 'slowing') { part = 1 - (1 - part) * (1 - part); }
      out.push(message(x + leg[0] * part, y + leg[1] * part, 2, ms + leg[2] * i / n));
    }
    x += leg[0];
    y += leg[1];
    ms += leg[2];
  });
  out.push(message(x, y, 4, ms));
  return out;
}
// The same swipe as the phone cuts it: lift, and at once down elsewhere.
function cut(messages, at, dx, dy) {
  var m = messages[at];
  var head = messages.slice(0, at + 1).concat([
    { x: m.x, y: m.y, phase: 4, ms: m.ms, ns: m.ns },
    { x: m.x + dx, y: m.y + dy, phase: 1, ms: m.ms, ns: m.ns }
  ]);
  return head.concat(messages.slice(at + 1).map(function (o) {
    return { x: o.x + dx, y: o.y + dy, phase: o.phase, ms: o.ms, ns: o.ns };
  }));
}
function run(messages, options, how) {
  return new Rig(options).play(messages, how).wait(4000);
}
function calm() { return swipe(100, 500, [[800, -60, 720]]); }
function quick() { return swipe(100, 500, [[800, -60, 200]]); }   // 4 units a ms
function brisk() { return swipe(100, 500, [[800, -60, 360]]); }   // 2.2 units a ms
function drag() { return swipe(500, 200, [[60, 460, 3000]]); }

// ---- the table: what the owner sees ----------------------------------------------------

check('touch and lift without moving gives nothing', function () {
  var r = run(swipe(500, 500, []));
  return same(r.events.map(function (e) { return e.type; }).join(), 'began');
});
check('a very small movement leans, springs back once at the lift, no step', function () {
  var r = run(swipe(500, 500, [[40, -20, 100]])), l = r.of('lean'), last = l[l.length - 1];
  if (r.moves().length) { return 'it stepped'; }
  if (l.length < 3) { return 'leans: ' + l.length; }
  if (!(l[l.length - 2].x > 0 && l[l.length - 2].y < 0)) { return 'leans the wrong way'; }
  if (last.x !== 0 || last.y !== 0 || last.t !== r.liftedAt) { return 'no spring back at the lift'; }
  return l.filter(function (e) { return e.x === 0 && e.y === 0; }).length === 1 ? '' : 'sprang back twice';
});
check('every lean is between -1 and 1', function () {
  var r = run(swipe(500, 500, [[-80, 80, 200]]), { settings: { speed: 0.75 } });
  return r.of('lean').length && r.of('lean').every(function (e) {
    return Math.abs(e.x) <= 1 && Math.abs(e.y) <= 1;
  }) ? '' : 'out of range, or none';
});
check('the first step ends the lean, before the step', function () {
  var r = run(calm()), kinds = r.events.map(function (e) {
    return e.type === 'lean' ? (e.x || e.y ? 'lean' : 'back') : e.type;
  });
  var back = kinds.indexOf('back');
  if (back < 0 || kinds[back + 1] !== 'move') { return kinds.join(); }
  return kinds.lastIndexOf('lean') < back && kinds.lastIndexOf('back') === back ? '' : kinds.join();
});
[['right', 150, 10], ['left', -150, 10], ['down', 10, 150], ['up', 10, -150]].forEach(function (d) {
  check('a short, meant swipe ' + d[0] + ' gives one step', function () {
    return same(steps(run(swipe(500, 500, [[d[1], d[2], 150]])).moves()), d[0]);
  });
});
check('a calm swipe across gives a few steps while the finger moves, none after', function () {
  var r = run(calm()), m = r.moves(), g = gaps(m);
  if (m.length < 3 || m.length > 7 || !only(m, 'right')) { return steps(m); }
  if (m[m.length - 1].t > r.liftedAt || r.glides().length) { return 'a step after the lift'; }
  return Math.min.apply(null, g) >= 100 ? '' : 'not spread: ' + g.join();
});
check('a slow drag gives single steps with time between, none after the lift', function () {
  var r = run(drag()), m = r.moves(), g = gaps(m);
  if (m.length < 2 || !only(m, 'down')) { return steps(m); }
  if (m[m.length - 1].t > r.liftedAt) { return 'a step after the lift'; }
  return Math.min.apply(null, g) >= 500 ? '' : 'too close: ' + g.join();
});
check('the same distance faster gives more steps', function () {
  var a = run(calm()).moves().length, b = run(brisk()).moves().length, c = run(quick()).moves().length;
  return b > a && c > a ? '' : [a, b, c].join();
});
check('faster gives more steps under the finger too', function () {
  var a = run(calm()).finger().length;
  var b = run(swipe(100, 500, [[700, 0, 250], [100, 0, 300, 'slowing']]));
  return !b.glides().length && b.finger().length > a ? '' : a + ' and ' + steps(b.moves());
});
check('a fast swipe goes on after the lift, further apart each time, and ends', function () {
  var r = run(quick()), g = r.glides(), d, i;
  if (g.length < 3 || !only(g, 'right')) { return steps(r.moves()); }
  if (g[0].t <= r.liftedAt) { return 'glide before the lift'; }
  d = gaps(r.finger().slice(-1).concat(g));
  for (i = 1; i < d.length; i += 1) { if (d[i] <= d[i - 1]) { return 'pauses ' + d.join(); } }
  return g[g.length - 1].t - r.liftedAt <= 1500 ? '' : 'it goes on too long';
});
check('every step after the lift is marked glide', function () {
  var r = run(quick());
  return r.moves().every(function (e) { return e.glide === (e.t > r.liftedAt); }) ? '' : steps(r.moves());
});
check('a faster swipe goes on for longer, up to a limit', function () {
  function lasts(ms) {
    var r = run(swipe(50, 500, [[900, 0, ms]])), g = r.glides();
    return g.length ? g[g.length - 1].t - r.liftedAt : 0;
  }
  var a = lasts(450), b = lasts(300), c = lasts(210), d = lasts(150);
  return a > 0 && b > a && c > b && d >= c && d <= 1500 ? '' : [a, b, c, d].join();
});
check('a fast swipe that slows in its very last moments still goes on', function () {
  var r = run(swipe(50, 500, [[760, 0, 190], [90, 0, 60, 'slowing']]));
  return r.glides().length ? '' : steps(r.moves());
});
check('a finger that slows smoothly to rest does not go on', function () {
  var r = run(swipe(50, 500, [[400, 0, 100], [450, 0, 300, 'slowing']]));
  return r.moves().length && !r.glides().length ? '' : steps(r.moves());
});
check('a fast finger that then rests before the lift does not go on', function () {
  var m = swipe(50, 500, [[760, 0, 190]]), l = m[m.length - 1], r;
  l.ms += 300;
  l.ns = l.ms * 1e6;
  r = run(m);
  return r.moves().length && !r.glides().length ? '' : steps(r.moves());
});
check('a new touch stops what goes on, and nothing of it comes later', function () {
  var r = new Rig().play(quick()).wait(200), n = r.glides().length, m = r.moves().length;
  if (!n) { return 'nothing was going on'; }
  r.play(swipe(500, 500, [])).wait(3000);
  return same(r.moves().length, m);
});
check('a click stops what goes on', function () {
  var r = new Rig().play(quick()).wait(200), n = r.moves().length;
  if (!r.glides().length) { return 'nothing was going on'; }
  r.send(message(0, 0, 5, clockOfPhone + 5000));
  r.wait(3000);
  return same(r.moves().length, n);
});
[5, 6, 7, 8, 9, 14, 18].forEach(function (id) {
  check('button ' + id + ' stops what goes on, then acts', function () {
    var r = new Rig().play(quick()).wait(200), n = r.moves().length;
    if (!r.glides().length) { return 'nothing was going on'; }
    r.tap(id).wait(3000);
    return same(r.moves().length, n) || same(buttons(r), 'press ' + trackpad.BUTTONS[id]);
  });
});
check('going back in the same touch steps back', function () {
  var r = run(swipe(200, 500, [[500, 0, 500], [-500, 0, 500]]));
  return same(steps(r.moves()), 'right right right left left left');
});
check('a small trembling back and forth does not step back', function () {
  var r = run(swipe(200, 500, [[300, 0, 300], [-40, 0, 60], [40, 0, 60], [-40, 0, 60], [40, 0, 60]]));
  return same(steps(r.moves()), 'right right');
});
check('trembling does not bring the next step nearer', function () {
  var r = run(swipe(200, 500, [[300, 0, 300], [-40, 0, 60], [40, 0, 60], [100, 0, 100]]));
  return same(steps(r.moves()), 'right right');
});
check('a slanted swipe steps along its main direction only', function () {
  var r = run(swipe(100, 200, [[800, 440, 720]])), q = run(swipe(200, 100, [[-150 + 550, 800, 200]]));
  return only(r.moves(), 'right') && only(q.moves(), 'down') && r.moves().length && q.moves().length ?
    '' : steps(r.moves()) + ' / ' + steps(q.moves());
});
check('a clear turn changes the direction', function () {
  var r = run(swipe(200, 200, [[430, 0, 430], [0, 430, 430]])), s = steps(r.moves());
  return /^right( right)+( down)+$/.test(s) && r.of('move').length >= 5 ? '' : s;
});
check('a turn back to the first direction works too', function () {
  var s = steps(run(swipe(200, 200, [[300, 0, 300], [0, 300, 300], [-190, 0, 300]])).moves());
  return /^right( right)*( down)+( left)+$/.test(s) ? '' : s;
});
check('a small drift to the side does not turn', function () {
  var r = run(swipe(200, 300, [[300, 0, 300], [10, 110, 150], [300, 0, 300]]));
  return r.moves().length >= 3 && only(r.moves(), 'right') ? '' : steps(r.moves());
});

// ---- the edge, the phone's cut ------------------------------------------------------------

check('sliding along the edge is no turn, and the swipe still goes on', function () {
  var m = swipe(500, 900, [[0, -900, 200]]), l = m.pop();
  m.push(message(250, 0, 2, l.ms + 60));
  m.push(message(200, 0, 4, l.ms + 80));
  var r = run(m);
  return only(r.moves(), 'up') && r.glides().length ? '' : steps(r.moves());
});
check('a fast finger that stays beyond the edge before the lift still goes on', function () {
  var m = swipe(100, 500, [[900, 0, 225]]), l = m.pop();
  m.push(message(1000, 500, 4, l.ms + 200));
  return run(m).glides().length ? '' : steps(run(m).moves());
});
check('a calm swipe into the edge does not go on', function () {
  var m = swipe(300, 500, [[700, 0, 600]]), l = m.pop(), r;
  m.push(message(1000, 480, 4, l.ms + 80));
  r = run(m);
  return r.moves().length && !r.glides().length && only(r.moves(), 'right') ? '' : steps(r.moves());
});
check('a swipe along the side of the field still steps', function () {
  return only(run(swipe(1000, 200, [[0, 500, 500]])).moves(), 'down') &&
    run(swipe(1000, 200, [[0, 500, 500]])).moves().length >= 2 ? '' : 'no';
});
[['calm', calm], ['fast', quick], ['slow', drag]].forEach(function (kind) {
  check('a ' + kind[0] + ' swipe cut in two gives what it gives uncut', function () {
    var whole = kind[1](), n = whole.length, a = run(whole), bad = '';
    [1, Math.floor(n / 3), Math.floor(n / 2), n - 3].forEach(function (at) {
      var b = run(cut(whole, at, whole[at].x > 500 ? -90 : 90, 130));
      var show = function (r) {
        return r.moves().map(function (e) { return e.dir + e.glide + e.t; }).join();
      };
      bad = bad || same(show(b), show(a), 'cut at ' + at) || same(b.began, 1, 'began');
    });
    return bad;
  });
});
check('nothing of a glide shows at a cut, even with the second half 40 ms late', function () {
  var whole = quick(), at = 9, m = cut(whole, at, -90, 100), arrivals = m.map(function (o, i) {
    return o.ms - m[0].ms + (i > at + 1 ? 40 : 0);
  });
  var r = run(m, {}, { arrivals: arrivals });
  return same(steps(r.moves()), steps(run(whole).moves())) || same(r.began, 1, 'began');
});
check('a cut keeps a lean', function () {
  var m = cut(swipe(500, 500, [[60, 0, 200]]), 5, 100, 100), r = run(m), l = r.of('lean');
  return r.moves().length === 0 && l[l.length - 2].x > 0.6 ? '' : 'the travel did not add up';
});
check('two separate swipes do not join', function () {
  var a = swipe(500, 500, [[60, 0, 60]], 900000), b = swipe(500, 500, [[60, 0, 60]], 900061);
  var r = new Rig().play(a).wait(1).play(b).wait(3000);
  return same(r.moves().length, 0) || same(r.began, 2, 'began');
});

// ---- rest, click and buttons inside a touch ---------------------------------------------------

check('a finger that rests 1 s: the lean springs back, the lift gives nothing', function () {
  var m = swipe(500, 500, [[60, 0, 60]]), l = m.pop(), r = new Rig().play(m), n;
  r.wait(990);
  if (r.of('lean').some(function (e) { return e.x === 0; })) { return 'too early'; }
  r.wait(20);
  n = r.of('lean').filter(function (e) { return e.x === 0; }).length;
  if (n !== 1) { return 'sprang back ' + n + ' times'; }
  n = r.events.length;
  r.send(message(900, l.y, 4, l.ms + 1500));
  r.wait(3000);
  return same(r.events.length, n);
});
check('1 s without a message ends the gesture, even if the next one is stamped earlier', function () {
  var m = swipe(500, 500, [[60, 0, 60]]), l = m.pop(), r = new Rig().play(m).wait(1010), n = r.events.length;
  r.send(message(800, 500, 2, l.ms + 900)).send(message(800, 500, 4, l.ms + 910)).wait(3000);
  return same(r.events.length, n);
});
[false, true].forEach(function (together) {
  check('a rested finger goes on from where it is' + (together ? ', all at once' : ''), function () {
    var m = swipe(200, 500, [[70, 0, 70]]), l = m.pop(), t = l.ms + 1500, i, r;
    m.push(message(400, 500, 2, t));
    for (i = 1; i <= 10; i += 1) { m.push(message(400, 500 + 15 * i, 2, t + 16 * i)); }
    m.push(message(400, 650, 4, t + 170));
    r = run(m, {}, { together: together });
    return same(steps(r.moves()), 'down') || same(r.began, 1, 'began');
  });
});
check('a click ends the swipe, and the rest of that touch gives nothing', function () {
  var m = calm(), r = new Rig(), n;
  r.play(m.slice(0, 20));
  n = r.moves().length;
  r.send(message(0, 0, 5, m[19].ms));
  r.play(cut(m, 30, -50, 50).slice(20)).wait(2000);
  return n && same(r.moves().length, n) || (n ? '' : 'no step before the click');
});
check('a button ends the swipe, and the rest of that touch gives nothing', function () {
  var m = quick(), r = new Rig(), n;
  r.play(m.slice(0, 7));
  n = r.moves().length;
  r.pad.button({ _hidC: 8, _hBtS: 1 });
  r.play(m.slice(7)).wait(2000);
  return n && same(r.moves().length, n) || (n ? '' : 'no step before the button');
});
check('the lean springs back before the button acts', function () {
  var m = swipe(500, 500, [[60, 0, 60]]), r = new Rig(), k;
  m.pop();
  r.play(m);
  r.pad.button({ _hidC: 8, _hBtS: 1 });
  k = r.events.slice(-2);
  return k[0].type === 'lean' && k[0].x === 0 && k[1].type === 'press' ? '' : JSON.stringify(k);
});

// ---- rhythm ---------------------------------------------------------------------------------------

[['calm', calm], ['brisk', brisk], ['fast', quick], ['slow', drag]].forEach(function (kind) {
  check('a ' + kind[0] + ' swipe gives the same steps when all arrives at once', function () {
    var m = kind[1]();
    return same(steps(run(m, {}, { together: true }).moves()), steps(run(m).moves()));
  });
  check('speed 0.75 gives fewer and 1.35 more steps, ' + kind[0], function () {
    var n = [0.75, 1, 1.35].map(function (s) {
      return run(kind[1](), { settings: { speed: s } }).moves().length;
    });
    return n[0] < n[1] && n[1] < n[2] ? '' : n.join();
  });
});
function wild() {
  var legs = [], i;
  for (i = 0; i < 12; i += 1) { legs.push([i % 2 ? -900 : 900, 0, 130]); }
  return swipe(50, 500, legs);
}
check('never more than 20 moves in a second, never closer than 50 ms', function () {
  var bad = '';
  [{ speed: 1.35, gapMs: 1 }, { speed: 50 }].forEach(function (s) {
    [false, true].forEach(function (together) {
      var r = new Rig({ settings: s }), i;
      for (i = 0; i < 3; i += 1) { r.play(wild(), { together: together }).wait(30); }
      r.play(quick()).wait(4000);
      if (r.moves().length < 10) { bad = 'only ' + r.moves().length + ' moves'; }
      if (mostInASecond(r.moves()) > 20 || Math.min.apply(null, gaps(r.moves())) < 50) {
        bad = mostInASecond(r.moves()) + ' in a second';
      }
    });
  });
  return bad;
});
check('few steps wait: the screen does not run on after a wild finger', function () {
  var m = wild(), r, late;
  m.pop();
  r = run(m);
  late = r.moves().filter(function (e) { return e.t > r.liftedAt; }).length;
  if (late > 3) { return late + ' steps after the finger stopped'; }
  r = run(m, {}, { together: true });
  // One at once, ten in the heap, two on the finger's clock.
  return r.moves().length <= 13 ? '' : r.moves().length + ' steps from one heap';
});
check('steps that wait come out while the finger rests on the field', function () {
  var m = swipe(50, 500, [[600, 0, 100]]), r;
  m.pop();
  r = new Rig().play(m).wait(500);
  return r.moves().some(function (e) { return e.t > r.liftedAt; }) ? '' : steps(r.moves());
});
check('gapMs given at began() holds for that touch, glide included', function () {
  var r = run(quick(), { onBegan: function (pad) { pad.settings({ gapMs: 120 }); } }), g = gaps(r.moves());
  return r.glides().length && Math.min.apply(null, g) >= 120 ? '' : g.join();
});
check('settings ignores unknown names and values that are not above 0', function () {
  var r = new Rig(), want = steps(run(calm()).moves()), bad = '';
  [undefined, null, 7, 'x', { speed: 0 }, { speed: -1 }, { speed: NaN }, { speed: '2' },
    { speed: Infinity }, { gapMs: -5 }, { gapMs: null }, { other: 3 }].forEach(function (v) {
    r.pad.settings(v);
  });
  r.play(calm()).wait(1000);
  bad = same(steps(r.moves()), want);
  r = new Rig({ settings: { speed: 1.35 } });
  r.pad.settings({ gapMs: 60 });
  r.play(calm()).wait(1000);
  return bad || (r.moves().length > want.split(' ').length ? '' : 'a part of the settings reset the rest');
});
check('began() comes first, once for each touch', function () {
  var r = new Rig().play(calm()).wait(500).play(quick()).wait(3000);
  return same(r.began, 2) || same(r.events[0].type, 'began');
});
check('drop() forgets waiting steps, the touch and held buttons go on', function () {
  var m = calm(), r = new Rig(), n;
  r.play(quick()).wait(150);
  n = r.moves().length;
  r.pad.drop();
  r.wait(2000);
  if (r.moves().length !== n) { return 'the glide went on'; }
  r.play(m.slice(0, 20));
  r.pad.drop();
  n = r.moves().length;
  r.play(m.slice(20));
  if (r.moves().length <= n) { return 'the touch ended'; }
  r.pad.button({ _hidC: 6, _hBtS: 1 });
  r.pad.drop();
  r.wait(700);
  return same(buttons(r), 'hold ok');
});
check('stop() forgets everything, and the object can be used again', function () {
  var r = new Rig({ doubles: true }), n;
  r.play(quick()).wait(150);
  r.pad.stop();
  n = r.moves().length;
  r.wait(2000);
  if (r.moves().length !== n) { return 'the glide went on'; }
  r.tap(7);
  r.pad.button({ _hidC: 6, _hBtS: 1 });
  r.pad.stop();
  n = r.events.length;
  r.wait(2000);
  r.pad.button({ _hidC: 6, _hBtS: 2 });
  if (r.events.length !== n) { return 'something came after stop()'; }
  r.play(calm()).wait(100);
  return r.moves().length > 3 ? '' : 'dead after stop()';
});

// ---- buttons -----------------------------------------------------------------------------------------

check('Play/Pause, volume and mute act when they go down', function () {
  var bad = '';
  [8, 9, 14, 18].forEach(function (id) {
    var r = new Rig();
    r.pad.button({ _hidC: id, _hBtS: 1 });
    bad = bad || same(buttons(r), 'press ' + trackpad.BUTTONS[id]);
    r.wait(1000).pad.button({ _hidC: id, _hBtS: 2 });
    bad = bad || same(r.events.length, 1);
  });
  return bad;
});
check('OK, Back and TV act when they come up, or hold at 600 ms', function () {
  var bad = '';
  [5, 6, 7].forEach(function (id) {
    var r = new Rig(), name = trackpad.BUTTONS[id];
    r.pad.button({ _hidC: id, _hBtS: 1 });
    r.wait(590);
    bad = bad || same(r.events.length, 0);
    r.pad.button({ _hidC: id, _hBtS: 2 });
    bad = bad || same(buttons(r), 'press ' + name);
    r = new Rig();
    r.pad.button({ _hidC: id, _hBtS: 1 });
    r.wait(600);
    bad = bad || same(buttons(r), 'hold ' + name);
    r.wait(500).pad.button({ _hidC: id, _hBtS: 2 });
    bad = bad || same(buttons(r.wait(1000)), 'hold ' + name);
  });
  return bad;
});
check('a hold whose timer is late is still a hold', function () {
  var r = new Rig();
  r.pad.button({ _hidC: 6, _hBtS: 1 });
  r.clock.t += 700;                       // the TV was busy: no timer ran
  r.pad.button({ _hidC: 6, _hBtS: 2 });
  return same(buttons(r.wait(1000)), 'hold ok');
});
check('a button that comes up without going down gives nothing', function () {
  var r = new Rig(), id;
  for (id = 0; id < 20; id += 1) { r.pad.button({ _hidC: id, _hBtS: 2 }); }
  return same(r.wait(1000).events.length, 0);
});
check('two quick TV presses: one double with doubles, two presses without', function () {
  var a = new Rig({ doubles: true }).tap(7).wait(120).tap(7).wait(1000);
  var b = new Rig().tap(7).wait(120).tap(7).wait(1000);
  return same(buttons(a), 'double tv') || same(buttons(b), 'press tv, press tv');
});
check('with doubles a single TV press comes 300 ms late, two slow ones are two', function () {
  var r = new Rig({ doubles: true }).tap(7), up = r.clock.t;
  r.wait(1000).tap(7).wait(1000);
  return same(buttons(r), 'press tv, press tv') || same(r.events[0].t - up, 300);
});
check('with doubles a TV press then a TV hold gives both', function () {
  var r = new Rig({ doubles: true }).tap(7).wait(120).tap(7, 900).wait(1000);
  return same(buttons(r), 'press tv, hold tv');
});

// ---- bad messages ----------------------------------------------------------------------------------------

check('bad messages emit nothing, never throw, and spoil nothing', function () {
  var bad = [undefined, null, 0, 'x', [], {}, { _cx: 1, _cy: 1, _tPh: 1 }, { _cx: 1, _cy: 1, _ns: 5 },
    { _cx: 1, _tPh: 1, _ns: 5 }, { _cy: 1, _tPh: 1, _ns: 5 }];
  var m = calm(), want = steps(run(m).moves()), r = new Rig(), n;
  [-1, 1001, NaN, Infinity, '5', null, {}].forEach(function (v) {
    bad.push({ _cx: v, _cy: 5, _tPh: 2, _ns: 5e15 }, { _cx: 5, _cy: v, _tPh: 1, _ns: 5e15 });
  });
  [0, 6, -1, 1.5, '1', null, NaN].forEach(function (v) { bad.push({ _cx: 5, _cy: 5, _tPh: v, _ns: 5e15 }); });
  ['1', null, NaN, Infinity, {}].forEach(function (v) { bad.push({ _cx: 5, _cy: 5, _tPh: 2, _ns: v }); });
  function all() { bad.forEach(function (c) { r.pad.touch(c); }); }
  all();
  [undefined, null, 1, {}, { _hidC: 6 }, { _hBtS: 1 }, { _hidC: 1, _hBtS: 1 }, { _hidC: '6', _hBtS: 1 },
    { _hidC: 6, _hBtS: 3 }, { _hidC: 'toString', _hBtS: 1 }, { _hidC: NaN, _hBtS: 1 }].forEach(function (c) {
    r.pad.button(c);
  });
  n = r.wait(2000).events.length;
  if (n) { return n + ' events'; }
  r.play(m.slice(0, 15));
  all();
  r.play(m.slice(15)).wait(2000);
  return same(steps(r.moves()), want);
});
check('a move or a lift from before the last one of its touch is ignored', function () {
  var m = calm(), want = steps(run(m).moves()), r = new Rig();
  r.play(m.slice(0, 15));
  r.send(message(900, 900, 2, m[10].ms));
  r.send(message(900, 900, 4, m[10].ms));
  r.play(m.slice(15)).wait(2000);
  return same(steps(r.moves()), want);
});
check('a move or a lift without a finger down gives nothing', function () {
  var r = new Rig();
  r.play(calm().slice(1)).wait(2000);
  return same(r.events.length, 0);
});
check('it works with the real clock when none is given', function () {
  var n = 0, pad = trackpad.create({ emit: function () { n += 1; } });
  pad.button({ _hidC: 8, _hBtS: 1 });
  trackpad.create().button({ _hidC: 8, _hBtS: 1 });
  return same(n, 1);
});

// ---- the recordings, when they are there --------------------------------------------------------------------

var folder = path.join(__dirname, 'recordings');
var SWIPES = [
  ['trackpad-run11.json', 26, 67, 'right', false, 'calm right'],
  ['trackpad-run11.json', 68, 112, 'left', false, 'calm left'],
  ['trackpad-run12.json', 5, 17, 'down', true, 'fast down 1'],
  ['trackpad-run12.json', 18, 31, 'up', true, 'fast up'],
  ['trackpad-run12.json', 32, 46, 'down', true, 'fast down 2'],
  ['trackpad-run12.json', 47, 61, 'left', true, 'fast left'],
  ['trackpad-run12.json', 62, 86, 'right', true, 'fast right'],
  ['trackpad-run12.json', 87, 263, 'down', false, 'slow drag down']
];

function recorded(name) { return JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')); }
function replay(rows, options, together) {
  var m = rows.map(function (q) { return { x: q[1], y: q[2], phase: q[3], ns: q[5], ms: q[5] / 1e6 }; });
  return run(m, options, {
    together: together,
    arrivals: rows.map(function (q) { return q[0] - rows[0][0]; })
  });
}

if (!fs.existsSync(folder)) {
  console.log('skip the recordings: the folder recordings/ is not here');
} else {
  if (showTable) { console.log('| Swipe | Under the finger | After the lift | Goes on for | Speed 0.75 / 1 / 1.35 |\n|---|---|---|---|---|'); }
  SWIPES.forEach(function (s) {
    var rows = recorded(s[0]).slice(s[1], s[2] + 1), name = 'recorded ' + s[5];
    var n = [0.75, 1, 1.35].map(function (v) { return replay(rows, { settings: { speed: v } }).moves().length; });
    var r = replay(rows), g = r.glides(), m = r.moves();
    if (showTable) {
      console.log('| ' + [s[5], r.finger().length, g.length,
        g.length ? Math.round(g[g.length - 1].t - r.liftedAt) + ' ms' : '-', n.join(' / ')].join(' | ') + ' |');
    }
    check(name + ': its own direction only, one touch', function () {
      return m.length && only(m, s[3]) ? same(r.began, 1, 'began') : steps(m);
    });
    check(name + (s[4] ? ': goes on after the lift' : ': nothing after the lift'), function () {
      var after = m.filter(function (e) { return e.t > r.liftedAt; }).length;
      return s[4] ? (g.length ? '' : steps(m)) : same(after + g.length, 0);
    });
    check(name + ': the same steps when all arrives at once', function () {
      return same(steps(replay(rows, {}, true).moves()), steps(m));
    });
    check(name + ': fewer steps at speed 0.75, more at 1.35', function () {
      return n[0] < n[1] && n[1] < n[2] ? '' : n.join();
    });
    if (s[5] === 'slow drag down') {
      check(name + ': single steps spread over its time', function () {
        return m.length >= 2 && Math.min.apply(null, gaps(m)) >= 500 ? '' : gaps(m).join();
      });
    }
  });
  check('recorded buttons of both recordings', function () {
    function play(name) {
      var r = new Rig({ doubles: true }), start = r.clock.t;
      recorded(name).forEach(function (q) {
        r.clock.to(start + q[0]);
        if (q.length === 3) { r.pad.button({ _hidC: q[1], _hBtS: q[2] }); }
        else { r.pad.touch({ _cx: q[1], _cy: q[2], _tPh: q[3], _ns: q[5] }); }
      });
      return r.wait(4000);
    }
    var a = play('trackpad-run11.json'), b = play('trackpad-run12.json');
    return same(buttons(a), 'press ok, press ok, press ok, press ok, press back, press tv, press mute, ' +
      'press volup, press volup, press voldown, press voldown') ||
      same(buttons(b), 'press playpause, hold ok, hold back, hold tv, double tv') ||
      same(a.began, 2, 'began') || same(b.began, 6, 'began');
  });
}

console.log((failed ? 'FAILED: ' : 'PASSED: ') + passed + ' ok, ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;
