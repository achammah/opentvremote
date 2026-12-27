'use strict';

// Turns the messages of an iPhone's Apple TV remote (finger and buttons)
// into steps and presses on a TV. What it must do: trackpad-behaviour.md.
// Where each value comes from: NOTES.md. Plain ES5, Node 4.4.3, no package.
//
// Distances are in units of the phone's field (1000 by 1000), times in ms,
// speeds in units per ms.

// --- Rule A: finger travel to steps ---------------------------------------
var STEP = 170;          // travel from one step to the next
var FIRST = STEP / 2;    // travel to the first step, and to the first step back
var TURN = STEP;         // sideways travel that is a turn
var FAST = 1.8;          // above this speed a finger is fast
var GAIN_MAX = 2;        // a fast finger's travel counts up to this many times
var SPEED_MS = 50;       // the finger's speed now: over this much time

// --- Rule B: going on after the lift ----------------------------------------
var RELEASE_MS = 150;    // the speed at the lift: over this much time
var RELEASE_MAX = 4;     // a faster lift than this adds nothing
var GLIDE_STEPS = 2;     // steps for each unit per ms of speed at the lift
var GLIDE_GROW = 1.2;    // each pause is this many times the one before
var GLIDE_LAST = 240;    // the last pause
var GLIDE_MAX_MS = 1300; // it never goes on for longer than this

// --- Waiting steps ----------------------------------------------------------
var GAP_MIN = 50;        // 20 moves a second at most
var WAIT_MAX = 2;        // steps that may wait, on the finger's own clock
var BURST_MAX = 10;      // steps that may wait when messages arrive in a heap
var LATE_MS = 70;        // how late a message may be before we stop expecting it

// --- Values that the behaviour page gives -----------------------------------
var REST_MS = 1000;
var HOLD_MS = 600;
var DOUBLE_MS = 300;
var FIELD = 1000;

var BUTTONS = {
  5: 'back', 6: 'ok', 7: 'tv', 8: 'volup', 9: 'voldown', 14: 'playpause', 18: 'mute'
};
var ON_RELEASE = { ok: true, back: true, tv: true };

var LONGEST_TIMER = 60000; // a longer wait is cut into pieces
var SEGMENTS_MAX = 600;    // memory of one touch

function isNumber(v) { return typeof v === 'number' && isFinite(v); }
function isPlace(v) { return isNumber(v) && v >= 0 && v <= FIELD; }
function onEdge(v) { return v <= 0 || v >= FIELD; }
function clampOne(v) { return Math.max(-1, Math.min(1, v)); }

function steadyNow() {
  var t = process.hrtime();
  return t[0] * 1000 + t[1] / 1e6;
}

function create(options) {
  var opt = options || {};
  var later = opt.setTimeout || setTimeout;
  var cancel = opt.clearTimeout || clearTimeout;
  var now = opt.now || steadyNow;

  var speed = 1;
  var gap = GAP_MIN;

  var touchNow = null;   // the touch under way, or the last one, lifted
  var queue = [];        // steps to emit: { dir, glide, gap, from }
  var queueTimer = null;
  var lastMove = null;   // when the last move was emitted
  var pendingTimer = null;
  var restTimer = null;
  var held = {};         // button name -> { at, timer, done }
  var tv = null;         // a TV press that may become a double: { at, timer }

  function emit(event) { if (typeof opt.emit === 'function') { opt.emit(event); } }

  function stopTimer(id) { if (id !== null) { cancel(id); } return null; }

  // ---- steps on their way out ----------------------------------------------

  function dueAt(item) {
    var t = lastMove === null ? item.from : lastMove + item.gap;
    return Math.max(t, item.from);
  }

  function pump() {
    var t, item, wait;
    queueTimer = stopTimer(queueTimer);
    while (queue.length) {
      t = now();
      if (lastMove !== null && lastMove > t) { lastMove = t; }
      item = queue[0];
      wait = dueAt(item) - t;
      if (wait > 0) {
        queueTimer = later(pump, Math.min(LONGEST_TIMER, Math.ceil(wait)));
        return;
      }
      queue.shift();
      lastMove = t;
      emit({ type: 'move', dir: item.dir, glide: item.glide });
      if (queueTimer !== null) { return; } // emit called us back
    }
  }

  function clearQueue() {
    queue = [];
    queueTimer = stopTimer(queueTimer);
  }

  function dropGlide() {
    queue = queue.filter(function (item) { return !item.glide; });
    pump();
  }

  // Steps wait on the finger's own clock first, so that what is kept and what
  // is dropped never depends on when the messages arrive.
  function plan(g, dir, count, t) {
    var at;
    while (count > 0) {
      at = Math.max(t, g.nextAt);
      if (at - t > WAIT_MAX * gap) { return; }
      g.pending.push({ at: at, dir: dir });
      g.nextAt = at + gap;
      count -= 1;
    }
  }

  // The finger's clock has reached t: the steps due by then go out.
  function release(g, t) {
    var item;
    while (g.pending.length && g.pending[0].at <= t) {
      item = g.pending.shift();
      if (queue.length < BURST_MAX) {
        queue.push({ dir: item.dir, glide: false, gap: gap, from: now() });
      }
    }
    pump();
  }

  // The finger may rest with steps still waiting; no message comes then.
  function watchPending(g) {
    pendingTimer = stopTimer(pendingTimer);
    if (!g.pending.length) { return; }
    pendingTimer = later(function () {
      pendingTimer = null;
      if (touchNow !== g || g.lifted || !g.pending.length) { return; }
      release(g, g.pending[0].at);
      if (touchNow === g && !g.lifted) { watchPending(g); }
    }, Math.min(LONGEST_TIMER, Math.max(0, Math.ceil(g.pending[0].at - g.t + LATE_MS))));
  }

  // ---- the finger ------------------------------------------------------------

  function leanTo(g, x, y) {
    x = Math.round(clampOne(x) * 100) / 100 || 0;
    y = Math.round(clampOne(y) * 100) / 100 || 0;
    if (x === g.leanX && y === g.leanY) { return; }
    g.leanX = x;
    g.leanY = y;
    emit({ type: 'lean', x: x, y: y });
  }

  // A gesture starts where the finger is, with nothing behind it.
  function restart(g) {
    g.axis = null;        // 'x' or 'y' once a direction is chosen
    g.dir = 0;            // 1 or -1 along the axis
    g.sumX = 0;           // travel while no direction is chosen
    g.sumY = 0;
    g.pos = 0;            // counted travel along the axis
    g.far = 0;            // the furthest it got in this direction
    g.next = 0;           // where the next step comes
    g.segments = [];      // the travel between two messages, newest last
    g.pending = [];       // steps waiting on the finger's clock
    g.nextAt = -Infinity;
    g.rested = false;
  }

  function dirName(g) {
    if (g.axis === 'x') { return g.dir > 0 ? 'right' : 'left'; }
    return g.dir > 0 ? 'down' : 'up';
  }

  // Speed along the chosen direction over the last span ms that were seen.
  // Time at the edge is not seen, and a piece without duration has no speed.
  function speedOver(g, span) {
    var time = 0, travel = 0, i, s, part;
    for (i = g.segments.length - 1; i >= 0 && time < span; i -= 1) {
      s = g.segments[i];
      if (s.dt > 0 && !(g.axis === 'x' ? s.edgeX : s.edgeY)) {
        part = Math.min(1, (span - time) / s.dt);
        travel += (g.axis === 'x' ? s.dx : s.dy) * part;
        time += s.dt * part;
      }
    }
    return travel / span;
  }

  function stepsReached(g, t) {
    var beyond = (g.pos - g.next) * g.dir;
    var count;
    if (beyond < 0) { return; }
    count = Math.floor(beyond / STEP) + 1;
    g.next += g.dir * STEP * count;
    plan(g, dirName(g), count, t);
  }

  function choose(g, axis, travel, t) {
    g.axis = axis;
    g.dir = travel < 0 ? -1 : 1;
    g.pos = travel * speed;
    g.far = g.pos;
    g.next = g.dir * FIRST;
    stepsReached(g, t);
  }

  // A turn: the newest piece of the way that went TURN to the side went less
  // than half of that along the old direction, to and fro counted together.
  function turned(g, t) {
    var side = 0, along = 0, i, s, isX = g.axis === 'x';
    for (i = g.segments.length - 1; i >= 0; i -= 1) {
      s = g.segments[i];
      side += isX ? s.dy : s.dx;
      along += Math.abs(isX ? s.dx : s.dy);
      if (along > TURN / 2) { break; }
      if (Math.abs(side) >= TURN) {
        g.segments = g.segments.slice(i);
        choose(g, isX ? 'y' : 'x', side, t);
        return true;
      }
    }
    // Older pieces than this can neither make a turn nor a speed.
    if (i > 0) { forget(g, i); }
    return false;
  }

  function forget(g, before) {
    var time = 0, i, s;
    for (i = g.segments.length - 1; i > 0; i -= 1) {
      s = g.segments[i];
      if (!s.edgeX && !s.edgeY) { time += s.dt; }
      if (i <= before && time >= RELEASE_MS) { break; }
    }
    if (i > 0) { g.segments = g.segments.slice(i); }
  }

  function travelled(g, x, y, t) {
    var dx = x - g.x, dy = y - g.y;
    var s = { dx: dx, dy: dy, dt: t - g.t, edgeX: onEdge(x), edgeY: onEdge(y) };
    var d, v, gain;

    // At the edge the other coordinate slides by itself.
    if (g.axis === 'x' && s.edgeX) { s.dy = 0; }
    if (g.axis === 'y' && s.edgeY) { s.dx = 0; }
    g.segments.push(s);
    if (g.segments.length > SEGMENTS_MAX) { g.segments.shift(); }

    if (g.axis === null) {
      g.sumX += dx;
      g.sumY += dy;
      if (Math.max(Math.abs(g.sumX), Math.abs(g.sumY)) * speed < FIRST) {
        leanTo(g, g.sumX * speed / FIRST, g.sumY * speed / FIRST);
        return;
      }
      leanTo(g, 0, 0);
      if (touchNow !== g || g.dead) { return; }
      if (Math.abs(g.sumX) >= Math.abs(g.sumY)) { choose(g, 'x', g.sumX, t); }
      else { choose(g, 'y', g.sumY, t); }
      return;
    }

    if (turned(g, t)) { return; }

    d = g.axis === 'x' ? s.dx : s.dy;
    v = Math.abs(speedOver(g, SPEED_MS));
    gain = Math.max(1, Math.min(GAIN_MAX, v / FAST));
    g.pos += d * speed * gain;
    if ((g.pos - g.far) * g.dir > 0) { g.far = g.pos; }
    if ((g.far - g.pos) * g.dir >= FIRST) {
      g.dir = -g.dir;
      g.next = g.far + g.dir * FIRST;
      g.far = g.pos;
    }
    stepsReached(g, t);
  }

  function glide(g) {
    var v, count, first, i, pause, total = 0, from = now();
    if (g.axis === null) { return; }
    v = speedOver(g, RELEASE_MS) * g.dir;
    if (v < FAST) { return; }
    count = Math.floor(Math.min(v, RELEASE_MAX) * GLIDE_STEPS * speed);
    first = GLIDE_LAST / Math.pow(GLIDE_GROW, count - 1);
    first = Math.max(first, gap);
    for (i = 0; i < count; i += 1) {
      pause = first * Math.pow(GLIDE_GROW, i);
      total += pause;
      if (total > GLIDE_MAX_MS) { break; }
      queue.push({ dir: dirName(g), glide: true, gap: pause, from: i ? from : from + pause });
    }
    pump();
  }

  function watchRest(g) {
    restTimer = stopTimer(restTimer);
    restTimer = later(function () {
      restTimer = null;
      if (touchNow !== g || g.lifted) { return; }
      g.rested = true;
      leanTo(g, 0, 0);
    }, REST_MS);
  }

  function stopFingerTimers() {
    restTimer = stopTimer(restTimer);
    pendingTimer = stopTimer(pendingTimer);
  }

  // A click or a button: the swipe is over, and so is the rest of its touch.
  function endSwipe() {
    var g = touchNow;
    clearQueue();
    stopFingerTimers();
    if (g) {
      g.dead = true;
      g.pending = [];
      leanTo(g, 0, 0);
    }
  }

  function fingerDown(x, y, t, ns) {
    var g = touchNow;
    if (g && g.lifted && g.ns === ns) {   // the phone cut one swipe in two
      g.lifted = false;
      g.x = x;
      g.y = y;
      dropGlide();
      if (touchNow === g && !g.dead) { watchRest(g); }
      return;
    }
    endSwipe();
    g = { x: x, y: y, t: t, ns: ns, lifted: false, dead: false, leanX: 0, leanY: 0 };
    restart(g);
    touchNow = g;
    watchRest(g);
    if (typeof opt.began === 'function') { opt.began(); }
  }

  function fingerMoved(g, x, y, t, ns, lift) {
    var rested = g.rested || t - g.t >= REST_MS;
    if (!g.dead) {
      stopFingerTimers();
      if (rested) {
        release(g, t);
        leanTo(g, 0, 0);
        restart(g);
      } else {
        release(g, t);
        if (touchNow === g && !g.dead) { travelled(g, x, y, t); }
        if (touchNow === g && !g.dead) { release(g, t); }
      }
    }
    if (touchNow !== g) { return; }       // a callback ended this touch
    g.x = x;
    g.y = y;
    g.t = t;
    g.ns = ns;
    if (lift) { g.lifted = true; }
    if (g.dead) { return; }
    if (lift) {
      leanTo(g, 0, 0);
      if (touchNow === g && !g.dead) { glide(g); }
    } else {
      watchRest(g);
      watchPending(g);
    }
  }

  function touch(content) {
    var x, y, phase, ns, g = touchNow;
    try {
      x = content._cx;
      y = content._cy;
      phase = content._tPh;
      ns = content._ns;
    } catch (e) { return; }
    if (!isPlace(x) || !isPlace(y) || !isNumber(ns)) { return; }
    if (phase === 1) {
      fingerDown(x, y, ns / 1e6, ns);
    } else if (phase === 5) {
      endSwipe();
    } else if (phase === 2 || phase === 3 || phase === 4) {
      if (!g || g.lifted || ns < g.ns) { return; }
      fingerMoved(g, x, y, ns / 1e6, ns, phase === 4);
    }
  }

  // ---- the buttons -------------------------------------------------------------

  function sendTv() {
    if (!tv) { return; }
    stopTimer(tv.timer);
    tv = null;
    emit({ type: 'press', name: 'tv' });
  }

  function holdNow(name, h) {
    if (h.done) { return; }
    h.done = true;
    h.timer = stopTimer(h.timer);
    if (name === 'tv') { sendTv(); }
    emit({ type: 'hold', name: name });
  }

  function buttonDown(name) {
    var h, t = now();
    endSwipe();
    // A TV press still waiting goes first, unless this can make it a double.
    if (tv && (name !== 'tv' || t - tv.at > DOUBLE_MS)) { sendTv(); }
    if (!ON_RELEASE[name]) {
      emit({ type: 'press', name: name });
      return;
    }
    if (held[name]) { return; }
    if (tv) { tv.timer = stopTimer(tv.timer); }
    h = { at: t, timer: null, done: false };
    held[name] = h;
    h.timer = later(function () {
      h.timer = null;
      if (held[name] === h) { holdNow(name, h); }
    }, HOLD_MS);
  }

  function buttonUp(name) {
    var h = held[name];
    if (!h) { return; }
    delete held[name];
    h.timer = stopTimer(h.timer);
    if (h.done) { return; }
    if (now() - h.at >= HOLD_MS) { holdNow(name, h); return; }
    if (name !== 'tv' || !opt.doubles) {
      emit({ type: 'press', name: name });
    } else if (tv) {
      stopTimer(tv.timer);
      tv = null;
      emit({ type: 'double', name: 'tv' });
    } else {
      tv = { at: now(), timer: later(sendTv, DOUBLE_MS) };
    }
  }

  function button(content) {
    var id, state;
    try {
      id = content._hidC;
      state = content._hBtS;
    } catch (e) { return; }
    if (!isNumber(id) || !BUTTONS.hasOwnProperty(id)) { return; }
    if (state === 1) { buttonDown(BUTTONS[id]); }
    else if (state === 2) { buttonUp(BUTTONS[id]); }
  }

  // ---- the rest of the interface -------------------------------------------------

  function settings(values) {
    var s, g;
    try {
      s = values.speed;
      g = values.gapMs;
    } catch (e) { return; }
    if (isNumber(s) && s > 0) { speed = s; }
    if (isNumber(g) && g > 0) { gap = Math.max(GAP_MIN, g); }
  }

  function drop() {
    clearQueue();
    pendingTimer = stopTimer(pendingTimer);
    if (touchNow) { touchNow.pending = []; }
  }

  function stop() {
    var name;
    clearQueue();
    stopFingerTimers();
    touchNow = null;
    for (name in held) {
      if (held.hasOwnProperty(name)) { stopTimer(held[name].timer); }
    }
    held = {};
    if (tv) { stopTimer(tv.timer); }
    tv = null;
  }

  settings(opt.settings);

  return { touch: touch, button: button, settings: settings, drop: drop, stop: stop };
}

module.exports = { create: create, BUTTONS: BUTTONS };
