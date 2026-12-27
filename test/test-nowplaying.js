/* lib/nowplaying.js: what the phone is told about a video, and what its buttons send back. No socket.
     node test/test-nowplaying.js
   nowplaying.json holds the bytes that Apple's own class accepted on a Mac. */
var fs = require('fs');
var path = require('path');
var root = path.join(__dirname, '..');
var lib = process.env.NOWPLAYING_LIB || path.join(root, 'lib');
var nowplaying = require(path.join(lib, 'nowplaying.js'));
var bplist = require(path.join(lib, 'bplist.js'));
var fixtureFile = path.join(__dirname, 'nowplaying.json');

var failed = 0;
var passed = 0;
function check(name, fn) {
  var result;
  try { result = fn(); } catch (e) { result = 'threw ' + e.message; }
  if (result === true) { passed += 1; console.log('ok   ' + name); return; }
  failed += 1;
  console.log('FAIL ' + name + ': ' + String(result).slice(0, 300));
}
function same(got, want) {
  var g = JSON.stringify(got);
  var w = JSON.stringify(want);
  return g === w ? true : 'got ' + g + ', wanted ' + w;
}

/* A clock and timers moved by hand: a day in December. */
var START = Date.UTC(2026, 11, 26, 18, 0, 0);
var APPLE_EPOCH = 978307200;
function rig() {
  var r = { time: START, timers: [], sent: [] };
  r.np = nowplaying.create({
    event: function (name, content) { r.sent.push({ at: r.time, name: name, content: content }); },
    now: function () { return r.time; },
    setTimeout: function (fn, ms) { var t = { fn: fn, due: r.time + ms }; r.timers.push(t); return t; },
    clearTimeout: function (t) { r.timers = r.timers.filter(function (x) { return x !== t; }); }
  });
  r.pass = function (ms) {
    var end = r.time + ms;
    var next;
    for (;;) {
      r.timers.sort(function (a, b) { return a.due - b.due; });
      next = r.timers[0];
      if (!next || next.due > end) { break; }
      r.timers.shift();
      r.time = next.due;
      next.fn();
    }
    r.time = end;
  };
  r.take = function () { var out = r.sent; r.sent = []; return out; };
  return r;
}

function video(extra) {
  var v = { playing: true, position: 12.5, duration: 2158.890001, title: 'A film', subtitlesOn: false, hasSubtitles: true };
  Object.keys(extra || {}).forEach(function (k) { v[k] = extra[k]; });
  return v;
}

/* The fields of one archive, by following its references. */
function fields(data) {
  var a = bplist.parse(data);
  var p = function (k) { return bplist.archiveProperty(a, ['root'].concat(k.split('.'))); };
  return { state: p('playbackState'), rate: p('playbackRate'), captions: p('captionsEnabled'), options: p('hasValidCaptionOptions'),
    title: p('metadata.title'), duration: p('metadata.duration'), offset: p('metadata.timeOffset'), stamp: p('metadata.timestamp'),
    image: p('imageData'), full: p('metadata.title') !== null };
}
function names(events) { return events.map(function (e) { return e.name; }).join(' '); }
function infos(events) {
  return events.filter(function (e) { return e.name === 'NowPlayingInfo'; }).map(function (e) { return fields(e.content.NowPlayingInfoKey); });
}
function flagsOf(np) {
  return [np.answer('FetchMediaControlStatus'), np.answer('MediaControlStatus'), np.answer('_iMC')];
}
function flagsAre(n) { return [{ MediaControlFlags: n }, { MediaControlFlags: n }, { _mcF: n }]; }

/* --- real numbers in the property list --- */
check('bplist writes numbers with decimals and reads them back', function () {
  var values = [2158.890001, 0.5, -3.25, 819998286.107226];
  return same(bplist.parse(bplist.write(values)), values);
});
/* The bytes the writer of d717a85 gave for this list, before real numbers were added. */
var BEFORE = '62706c6973743030a60001000200030004000500061200000000120000000712ffffffff6100e909d1000700085161516200000008000000150000001a0000001f0000002400000027000000280000002d0000002f0000000000000402000000000000000900000000000000000000000000000031';
check('bplist writes whole numbers and the rest as before', function () {
  return same(bplist.write([0, 7, 4294967295, '\u00e9', true, { a: 'b' }]).toString('hex'), BEFORE);
});
check('bplist still refuses what is no plist number', function () {
  var refused = [-1, 4294967296, NaN, Infinity, -Infinity].filter(function (v) {
    try { bplist.write([v]); return false; } catch (e) { return true; }
  });
  return same(refused.length, 5);
});

/* --- states and flags --- */
check('no video: flags 256', function () { return same(flagsOf(rig().np), flagsAre(256)); });
check('playing: flags 1805', function () { var r = rig(); r.np.set(video()); return same(flagsOf(r.np), flagsAre(1805)); });
check('paused: flags 1806', function () { var r = rig(); r.np.set(video({ playing: false })); return same(flagsOf(r.np), flagsAre(1806)); });
check('cleared: flags 256', function () { var r = rig(); r.np.set(video()); r.np.clear(); return same(flagsOf(r.np), flagsAre(256)); });

/* --- what is sent --- */
check('a new video sends both flag events and one full update', function () {
  var r = rig();
  r.np.set(video());
  var e = r.take();
  if (names(e) !== '_iMC MediaControlStatus NowPlayingInfo') { return names(e); }
  return same([e[0].content, e[1].content], [{ _mcF: 1805 }, { MediaControlFlags: 1805 }]);
});
check('the full update carries the video', function () {
  var r = rig();
  r.np.set(video());
  return same(infos(r.take())[0], { state: 1, rate: 1, captions: false, options: true, title: 'A film', duration: 2158.890001,
    offset: 12.5, stamp: START / 1000 - APPLE_EPOCH, image: null, full: true });
});
check('the same state again, and a position that only advances, send nothing', function () {
  var r = rig();
  var i;
  r.np.set(video());
  r.take();
  for (i = 1; i <= 40; i += 1) { r.pass(250); r.np.set(video({ position: 12.5 + i / 4 })); }
  return same(r.sent.length, 0);
});
check('pause sends flags 1806 and state 2, rate 0 at the present position', function () {
  var r = rig();
  r.np.set(video());
  r.take();
  r.pass(3000);
  r.np.set(video({ playing: false, position: 15.5 }));
  var e = r.take();
  var f = infos(e)[0];
  return same([names(e), e[0].content._mcF, f.state, f.rate, f.offset], ['_iMC MediaControlStatus NowPlayingInfo', 1806, 2, 0, 15.5]);
});
check('a jump in the position sends the new position, and no flags', function () {
  var r = rig();
  r.np.set(video());
  r.take();
  r.pass(1000);
  r.np.set(video({ position: 23.5 }));
  var e = r.take();
  return same([names(e), infos(e)[0] && infos(e)[0].offset], ['NowPlayingInfo', 23.5]);
});
check('a skip while paused is sent', function () {
  var r = rig();
  r.np.set(video({ playing: false }));
  r.pass(1000);
  r.take();
  r.np.set(video({ playing: false, position: 2.5 }));
  return same(infos(r.take()).map(function (f) { return f.offset; }), [2.5]);
});
check('subtitles turned on sends a partial update only', function () {
  var r = rig();
  r.np.set(video());
  r.take();
  r.pass(1000);
  r.np.set(video({ position: 13.5, subtitlesOn: true }));
  var e = r.take();
  var f = infos(e)[0];
  return same([names(e), f.full, f.captions, f.options, f.state], ['NowPlayingInfo', false, true, true, null]);
});
check('a new title or a new duration sends a full update', function () {
  var r = rig();
  r.np.set(video());
  r.pass(1000);
  r.take();
  r.np.set(video({ position: 13.5, title: 'Another' }));
  r.pass(1000);
  r.np.set(video({ position: 14.5, title: 'Another', duration: 90 }));
  return same(infos(r.take()).map(function (f) { return [f.title, f.duration, f.full]; }),
    [['Another', 2158.890001, true], ['Another', 90, true]]);
});
check('clear sends flags 256 and state stopped, once', function () {
  var r = rig();
  r.np.set(video({ subtitlesOn: true }));
  r.take();
  r.np.clear();
  r.np.clear();
  var e = r.take();
  var f = infos(e)[0];
  return same([names(e), e[0].content._mcF, f.state, f.rate, f.captions, f.options, f.full],
    ['_iMC MediaControlStatus NowPlayingInfo', 256, 3, 0, false, false, false]);
});
check('clear before any video sends nothing', function () { var r = rig(); r.np.clear(); return same(r.sent.length, 0); });

/* --- at most two full updates a second --- */
check('many changes: never more than 2 full updates in a second, and the last state arrives', function () {
  var r = rig();
  var i;
  var j;
  for (i = 0; i < 300; i += 1) { r.np.set(video({ title: 'T' + i })); r.pass(10); }
  r.pass(2000);
  var full = r.sent.filter(function (e) { return e.name === 'NowPlayingInfo' && fields(e.content.NowPlayingInfoKey).full; });
  for (i = 0; i < full.length; i += 1) {
    for (j = 0; i + j < full.length && full[i + j].at - full[i].at < 1000; j += 1) { continue; }
    if (j > 2) { return j + ' full updates within a second'; }
  }
  return same([full.length >= 6, fields(full[full.length - 1].content.NowPlayingInfoKey).title], [true, 'T299']);
});
check('a held update is dropped when the video is cleared', function () {
  var r = rig();
  r.np.set(video());
  r.np.set(video({ title: 'held' }));
  r.np.clear();
  r.take();
  r.pass(2000);
  return same(r.sent.length, 0);
});
check('a held update is not sent when the state came back', function () {
  var r = rig();
  r.np.set(video());
  r.np.set(video({ title: 'held' }));
  r.np.set(video());
  r.take();
  r.pass(2000);
  return same(r.sent.length, 0);
});

/* --- a phone that subscribes later --- */
check('a late subscriber gets the present state', function () {
  var r = rig();
  r.np.set(video());
  r.pass(5000);
  r.np.set(video({ position: 17.5, subtitlesOn: true }));
  r.pass(5000);
  r.np.set(video({ position: 22.5, subtitlesOn: true }));
  var a = r.np.answer('NowPlayingInfo');
  var f = fields(a.NowPlayingInfoKey);
  return same([f.full, f.state, f.captions, f.title, f.offset, f.stamp], [true, 1, true, 'A film', 22.5, r.time / 1000 - APPLE_EPOCH]);
});
check('a late subscriber with no video gets state stopped', function () {
  return same(fields(rig().np.answer('NowPlayingInfo').NowPlayingInfoKey).state, 3);
});
check('the request for the now-playing information is answered empty, as the Apple TV answers', function () {
  var r = rig();
  r.np.set(video());
  return same([r.np.answer('FetchCurrentNowPlayingInfoEvent'), r.np.answer('FetchAttentionState'), r.np.answer(undefined)], [{}, null, null]);
});

/* --- the phone's buttons: the messages an iPhone sends --- */
function phone(name, content) { return { _i: name, _x: 3280887800, _t: 2, _btHP: false, _c: content }; }
[['Play/Pause released', phone('_hidC', { _hBtS: 2, _hidC: 14 }), { type: 'playpause' }],
  ['Play/Pause pressed: nothing yet', phone('_hidC', { _hBtS: 1, _hidC: 14 }), null],
  ['another key', phone('_hidC', { _hBtS: 2, _hidC: 6 }), null],
  ['skip back', phone('MediaControlCommand', { MediaControlCommand: 7, MessageKeySkipSeconds: -10 }), { type: 'skip', seconds: -10 }],
  ['skip forward', phone('MediaControlCommand', { MediaControlCommand: 7, MessageKeySkipSeconds: 10 }), { type: 'skip', seconds: 10 }],
  ['another media command', phone('MediaControlCommand', { MediaControlCommand: 1, MessageKeySkipSeconds: 10 }), null],
  ['subtitles off', phone('ToggleCaptions', { CaptionsEnabled: 'NO' }), { type: 'subtitles', on: false }],
  ['subtitles on', phone('ToggleCaptions', { CaptionsEnabled: 'YES' }), { type: 'subtitles', on: true }],
  ['subtitles, an unknown text', phone('ToggleCaptions', { CaptionsEnabled: 'no' }), null]
].forEach(function (c) {
  check('command: ' + c[0], function () { return same(rig().np.command(c[1]), c[2]); });
});

/* --- garbage --- */
var GARBAGE = [undefined, null, 0, 1, NaN, true, '', 'x', [], {}, [1], new Buffer(3), function () {}, { _i: '_hidC' },
  { _i: '_hidC', _c: null }, { _i: 'MediaControlCommand', _c: 'x' }, { _i: 'ToggleCaptions', _c: {} }, { _i: 'ToggleCaptions', _c: { CaptionsEnabled: 1 } },
  { _i: 'MediaControlCommand', _c: { MediaControlCommand: 7 } }, { _i: 'MediaControlCommand', _c: { MediaControlCommand: 7, MessageKeySkipSeconds: '10' } },
  { _i: 'MediaControlCommand', _c: { MediaControlCommand: 7, MessageKeySkipSeconds: Infinity } },
  { _i: 'MediaControlCommand', _c: { MediaControlCommand: 7, MessageKeySkipSeconds: 1e12 } }, { _i: '__proto__', _c: {} }, { _i: 'constructor', _c: {} }];
check('garbage from the phone gives null and never throws', function () {
  var np = rig().np;
  return same(GARBAGE.filter(function (g) { return np.command(g) !== null; }).length, 0);
});
check('garbage from the app never throws and writes only readable archives', function () {
  var r = rig();
  var odd = [NaN, Infinity, -1, 1e300, 'x', null, undefined, {}, true];
  GARBAGE.forEach(function (g) { r.np.set(g); r.np.answer(g); r.pass(600); });
  odd.forEach(function (v) { r.np.set({ playing: v, position: v, duration: v, title: v, subtitlesOn: v, hasSubtitles: v }); r.pass(600); });
  odd.forEach(function (v) { r.np.set(video({ position: v, duration: v })); r.pass(600); });
  var bad = infos(r.sent).filter(function (f) { return f.full && !(f.offset >= 0 && f.offset <= 1e9 && f.duration >= 0 && f.duration <= 1e9); });
  return same([r.sent.length > 0, bad.length], [true, 0]);
});

/* --- the title --- */
var LONG = new Array(5001).join('x');
var EMOJI = 'Caf\u00e9 \ud83c\udfac \u65e5\u672c';
var SPLIT = new Array(200).join('a') + '\ud83c\udfac' + 'tail';
function titleSent(title) { var r = rig(); r.np.set(video({ title: title })); return infos(r.sent)[0].title; }
check('a title of 5,000 characters is cut to 200', function () { return same(titleSent(LONG), LONG.slice(0, 200)); });
check('a title with emoji and other scripts arrives whole', function () { return same(titleSent(EMOJI), EMOJI); });
check('a cut never leaves half an emoji', function () { return same(titleSent(SPLIT), new Array(200).join('a')); });
check('half an emoji from the app is replaced', function () { return same(titleSent('a\ud83cb\udfacc'), 'a\ufffdb\ufffdc'); });
check('the title is written to no log', function () {
  var written = [];
  var out = process.stdout.write;
  var err = process.stderr.write;
  process.stdout.write = process.stderr.write = function (s) { written.push(String(s)); return true; };
  try {
    var r = rig();
    r.np.set(video({ title: 'SECRETTITLE' }));
    r.np.answer('NowPlayingInfo');
    r.np.clear();
  } finally { process.stdout.write = out; process.stderr.write = err; }
  return same([written.length, r.sent.length > 0], [0, true]);
});

/* --- Apple's class and the kept bytes --- */
function cases() {
  var out = {};
  function full(name, extra) { var r = rig(); r.np.set(video(extra)); out[name] = r.np.answer('NowPlayingInfo').NowPlayingInfoKey; }
  full('playing', {});
  full('paused', { playing: false, subtitlesOn: true });
  full('noTitleNoDuration', { title: undefined, duration: undefined, hasSubtitles: false, subtitlesOn: true, position: 0 });
  full('emoji', { title: EMOJI });
  full('longTitle', { title: LONG });
  var r = rig();
  r.np.set(video());
  r.take();
  r.pass(1000);
  r.np.set(video({ position: 13.5, subtitlesOn: true }));
  out.captionsPartial = r.take()[0].content.NowPlayingInfoKey;
  r.np.clear();
  out.stopped = r.take()[2].content.NowPlayingInfoKey;
  return out;
}

var built = null;
check('seven archives are built: playing, paused, stopped, with and without metadata', function () {
  var c = cases();
  built = {};
  Object.keys(c).forEach(function (k) { built[k] = c[k].toString('base64'); });
  return same([Object.keys(built).length, fields(c.stopped).state, fields(c.paused).state, fields(c.captionsPartial).full], [7, 3, 2, false]);
});

function stamp(seconds) { return START / 1000 - APPLE_EPOCH + seconds; }
function meta(title, duration, offset) {
  return { title: title, duration: duration, timeOffset: offset, timestamp: stamp(0), kind: 0, isAppleOriginal: false };
}
function info(state, rate, captions, options, metadata) {
  return { playbackState: state, playbackRate: rate, captionsEnabled: captions, hasValidCaptionOptions: options, imageData: null, metadata: metadata };
}
var WANTED = {
  playing: info(1, 1, false, true, meta('A film', 2158.890001, 12.5)),
  paused: info(2, 0, true, true, meta('A film', 2158.890001, 12.5)),
  noTitleNoDuration: info(1, 1, false, false, meta('', 0, 0)),
  emoji: info(1, 1, false, true, meta(EMOJI, 2158.890001, 12.5)),
  longTitle: info(1, 1, false, true, meta(LONG.slice(0, 200), 2158.890001, 12.5)),
  captionsPartial: info(null, null, true, true, null),
  stopped: info(3, 0, false, false, null)
};

/* Apple's answer in our order of keys; JSON writes true as true, 1 as 1. */
function ordered(o) {
  if (!o || typeof o !== 'object') { return o; }
  var like = info(0, 0, 0, 0, null);
  var keys = Object.prototype.hasOwnProperty.call(o, 'title') ? Object.keys(meta('', 0, 0)) : Object.keys(like);
  var out = {};
  keys.forEach(function (k) { out[k] = k === 'metadata' ? ordered(o[k]) : o[k]; });
  return out;
}
function near(a, b) {
  if (typeof a === 'number' && typeof b === 'number') { return Math.abs(a - b) < 1e-6; }
  if (a && b && typeof a === 'object') { return Object.keys(b).every(function (k) { return near(a[k], b[k]); }); }
  return a === b;
}
check('the bytes are those Apple\'s class accepted (test/nowplaying.json)', function () {
  var kept = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
  var differ = Object.keys(WANTED).filter(function (k) { return kept[k] !== built[k]; });
  return same(differ, []);
});

/* The default clock and timer: a held update arrives on its own. */
var realSent = [];
var real = nowplaying.create({ event: function (name, content) { realSent.push({ at: Date.now(), name: name, content: content }); } });
real.set(video());
real.set(video({ title: 'held' }));
setTimeout(function () {
  check('with the real clock the held update arrives after about half a second', function () {
    var full = realSent.filter(function (e) { return e.name === 'NowPlayingInfo'; });
    if (full.length !== 2) { return full.length + ' updates'; }
    var gap = full[1].at - full[0].at;
    return same([fields(full[1].content.NowPlayingInfoKey).title, gap >= 450 && gap < 2000], ['held', true]);
  });
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}, 900);
