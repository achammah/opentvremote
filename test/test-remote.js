/* lib/remote.js through the real receiver.js: a scripted phone over a real encrypted connection, a fake page
   over HTTP that follows docs/page.md, a fake driver and the Samsung driver with its stand-in TV. No TV, no iPhone.
   PAIR_ROOT points at another copy; an argument runs only the tests whose name holds it. */
var fs = require('fs');
var path = require('path');
var rig = require('./rig.js');
var check = rig.check;
var wait = rig.wait;
var until = rig.until;

var tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function times(n, fn) { var out = []; var i; for (i = 0; i < n; i += 1) { out.push(fn(i)); } return out; }

/* A service, a page that says what is told, and a verified phone.
   give: that of startService, and page: what the page tells (null: no page). */
function world(give) {
  var w = { keys: give.keys || rig.fakeKeys() };
  give.keys = w.keys;
  return rig.startService(give).then(function (tv) {
    w.tv = tv;
    w.page = give.page === null ? null : rig.openPage(tv.appPort, tv.appToken, give.page || { front: true });
    return rig.newPhone(tv);
  }).then(function (phone) {
    w.phone = phone;
    return until(function () { return !w.page || (w.page.boot && w.page.of('tvkeys').length); });
  }).then(function () { return wait(50); }).then(function () {
    if (w.page) { w.page.events.length = 0; }
    w.end = function () {
      if (w.page) { w.page.kill(); }
      w.phone.close();
      w.tv.stop();
    };
    /* No error was recorded by the program meanwhile. */
    w.quiet = function () { return w.tv.status().then(function (s) { return s.errors.join(' | '); }); };
    return w;
  });
}
var FRONT = { front: true };
var HIDDEN = { front: false };
var ns = 1e15;
/* A swipe to the right, sent in one burst; the speed, in field units a second, is in its times. The finger lifts when lift is true. */
function swipe(phone, from, to, unitsASecond, lift) {
  var n = Math.max(2, Math.round((to - from) / unitsASecond * 1000 / 16));
  ns += 5e9;
  phone.touch(from, 500, 1, ns);
  times(n, function (i) { phone.touch(Math.round(from + (to - from) * (i + 1) / n), 500, 2, ns + (i + 1) * 16e6); });
  if (lift) { phone.touch(to, 500, 4, ns + (n + 1) * 16e6); }
  return { at: ns + (n + 1) * 16e6 };
}

/* ---- every button, to the page and to the TV ---- */
[[FRONT, 'ok back tv playpause HOLD ok HOLD back / volup voldown mute home'], [HIDDEN, 'nothing / ok back home playpause volup voldown mute ok back home']].forEach(function (c) {
  test('every button, pressed and held, with the app ' + (c[0] === FRONT ? 'in front' : 'not in front'), function (name) {
    return world({ page: c[0] }).then(function (w) {
      [6, 5, 7, 14, 8, 9, 18].forEach(function (code) { w.phone.press(code); });
      /* The first messages of a connection may still be on their way: a hold counts from its arrival. */
      return wait(400).then(function () { return [6, 5, 7].reduce(function (p, code) {
        return p.then(function () { w.phone.button(code, true); return wait(900); }).then(function () { w.phone.button(code, false); return wait(50); });
      }, Promise.resolve()); }).then(w.quiet).then(function (errors) {
        w.end();
        var got = rig.short(rig.acts(w.page)) + ' / ' + rig.short(w.keys.keys);
        check(name, got === c[1] && errors === '', got + errors);
      });
    });
  });
});

test('skip, subtitles and Play/Pause: to the page in front once each, Play/Pause alone to the TV when it is not', function (name) {
  return Promise.all([world({ page: FRONT }), world({ page: HIDDEN })]).then(function (pair) {
    return Promise.all(pair.map(function (w) {
      w.phone.press(14);
      return w.phone.ask('MediaControlCommand', { MediaControlCommand: 7, MessageKeySkipSeconds: -10 }).then(function () {
        return w.phone.ask('MediaControlCommand', { MediaControlCommand: 7, MessageKeySkipSeconds: 10 });
      }).then(function () { return w.phone.ask('ToggleCaptions', { CaptionsEnabled: 'YES' }); }).then(function () {
        return w.phone.ask('ToggleCaptions', { CaptionsEnabled: 'NO' });
      }).then(function (last) { w.last = last; return wait(200); });
    })).then(function () {
      var got = pair.map(function (w) { w.end(); return rig.short(rig.acts(w.page)) + ' / ' + rig.short(w.keys.keys); });
      check(name, got[0] === 'playpause skip -10 skip 10 subtitles true subtitles false / nothing' && got[1] === 'nothing / playpause' &&
        same(pair[0].last._c, {}) && pair[0].last._ec === undefined, got.join('; '));
    });
  });
});

test('a video set, paused and cleared reaches the phone that asked, one that joins late too, and no other', function (name) {
  var late;
  var other;
  return world({ page: FRONT }).then(function (w) {
    function flags(p) { return p.events('MediaControlStatus').map(function (e) { return e._c.MediaControlFlags; }).join(' '); }
    function infos(p) {
      return p.events('NowPlayingInfo').map(function (e) { var a = rig.archived(e._c.NowPlayingInfoKey); return a.state + ':' + a.title; }).join(' ');
    }
    var video = { playing: true, position: 100, duration: 3000, title: 'A film', subtitlesOn: false, hasSubtitles: true };
    var first;
    w.phone.send('_interest', { _regEvents: ['MediaControlStatus', 'NowPlayingInfo', '_iMC'] }, 1);
    return rig.newPhone(w.tv).then(function (p) {
      other = p;
      return other.ask('_systemInfo', {});
    }).then(function () { return w.page.post({ video: video }); }).then(function () { return wait(1500); }).then(function () {
      return rig.newPhone(w.tv);
    }).then(function (p) {
      late = p;
      late.send('_interest', { _regEvents: ['MediaControlStatus', 'NowPlayingInfo'] }, 1);
      return until(function () { return late.events('NowPlayingInfo').length; });
    }).then(function () {
      return late.ask('FetchMediaControlStatus');
    }).then(function (answer) {
      first = answer._c.MediaControlFlags;
      video.playing = false;
      video.position = 102;
      return w.page.post({ video: video });
    }).then(function () { return wait(700); }).then(function () { return w.page.post({ video: null }); }).then(function () { return wait(300); }).then(function () {
      var position = rig.archived(late.events('NowPlayingInfo')[0]._c.NowPlayingInfoKey).position;
      check(name + ': the flags', flags(w.phone) === '256 1805 1806 256' && flags(late) === '1805 1806 256' && first === 1805, flags(w.phone) + '; late ' + flags(late));
      check(name + ': what plays', infos(w.phone) === '3:null 1:A film 2:A film 3:null' && infos(late) === '1:A film 2:A film 3:null',
        infos(w.phone) + '; late ' + infos(late));
      check(name + ': the late phone gets the present position', position > 101.2 && position < 104, String(position));
      check(name + ': the phone that asked for nothing gets nothing', other.got.filter(function (m) { return m._t === 1; }).length === 0);
      late.close();
      other.close();
      w.end();
    });
  });
});

/* ---- the TV's permission ---- */
test('TV held with no permission asks once, and sends home; a press in the app and volume do not ask', function (name) {
  return world({ page: FRONT, keys: rig.fakeKeys('idle') }).then(function (w) {
    function hold() { w.phone.button(7, true); return wait(750).then(function () { w.phone.button(7, false); return wait(80); }); }
    w.phone.press(8);
    w.phone.press(18);
    var before;
    return wait(50).then(function () { before = w.keys.asks; return w.page.post({ front: false }); }).then(function () { w.phone.press(6); w.phone.press(7); return wait(100); }).then(function () {
      return hold().then(hold).then(function () {
        var asked = w.keys.asks;
        w.keys.enter('ready');
        return hold().then(function () {
          var states = w.page.of('tvkeys').map(function (e) { return e.state; }).join(' ');
          w.end();
          check(name, before === 0 && asked === 1 && w.keys.asks === 1 && rig.short(w.keys.keys) === 'volup mute ok home*4' &&
            rig.short(rig.acts(w.page)) === 'nothing' && states === 'asking ready', 'asked ' + before + ' then ' + asked + '; ' + rig.short(w.keys.keys) + '; the page heard ' + states);
        });
      });
    });
  });
});

test('the page asks for the permission as an act of the owner; while it is asked or given, not again', function (name) {
  return world({ page: FRONT, keys: rig.fakeKeys('refused') }).then(function (w) {
    return w.page.post({ ask: true }).then(function () { return w.page.post({ ask: true }); }).then(function () {
      w.keys.enter('ready');
      return w.page.post({ ask: true });
    }).then(function () { w.end(); check(name, w.keys.asks === 1, 'asked ' + w.keys.asks); });
  });
});

/* ---- who acts, when it changes ---- */
test('the app killed without a word: after 3 s the TV gets the moves, the keyboard goes, the video buttons go', function (name) {
  return world({ page: { front: true, field: { open: true, text: '' }, video: { playing: true, position: 1, duration: 9, title: 'x' } } }).then(function (w) {
    w.phone.send('_interest', { _regEvents: ['MediaControlStatus'] }, 1);
    return w.phone.ask('_tiStart').then(function (a) {
      w.open = !!a._c._tiD;
      w.page.kill();
      return wait(1000);
    }).then(function () {
      w.phone.press(6);
      return wait(100);
    }).then(function () {
      w.early = rig.short(w.keys.keys);
      return until(function () { return w.phone.events('_tiStopped').length; }, 5000);
    }).then(function (stopped) {
      swipe(w.phone, 100, 500, 1000, true);
      w.phone.press(6);
      return wait(400).then(function () {
        var flags = w.phone.events('MediaControlStatus').map(function (e) { return e._c.MediaControlFlags; }).join(' ');
        w.end();
        check(name, w.open && stopped && w.early === 'nothing' && w.keys.keys.length >= 2 && w.keys.keys[0] === 'right' && w.keys.keys.indexOf('ok') > 0 && flags === '1805 256',
          'at 1 s ' + w.early + ', after 3 s ' + rig.short(w.keys.keys) + ', flags ' + flags);
      });
    });
  });
});

test('a swipe keeps the way it had at the first touch when the front changes; what waits is dropped; the next goes the new way', function (name) {
  return Promise.all([world({ page: FRONT }), world({ page: HIDDEN })]).then(function (pair) {
    return Promise.all(pair.map(function (w, i) {
      var s = swipe(w.phone, 0, 300, 700, false);
      return wait(250).then(function () { return w.page.post({ front: i === 1 }); }).then(function () {
        w.before = [rig.acts(w.page).length, w.keys.keys.length];
        /* The finger goes on in the same touch. */
        times(20, function (k) { w.phone.touch(300 + 30 * (k + 1), 500, 2, s.at + (k + 1) * 16e6); });
        w.phone.touch(900, 500, 4, s.at + 21 * 16e6);
        return wait(1500);
      }).then(function () {
        w.after = [rig.acts(w.page).length, w.keys.keys.length];
        swipe(w.phone, 0, 300, 700, true);
        return wait(500);
      }).then(function () {
        w.next = [rig.acts(w.page).length - w.after[0], w.keys.keys.length - w.after[1]];
        w.end();
      });
    })).then(function () {
      var a = pair[0];
      var b = pair[1];
      check(name + ': in front, then hidden', a.before[0] > 0 && a.before[1] === 0 && a.after[0] > a.before[0] && a.after[1] === 0 && a.next[0] === 0 && a.next[1] > 0,
        'page/TV ' + [a.before, a.after, a.next].map(function (x) { return x.join('/'); }).join(', '));
      check(name + ': hidden, then in front', b.before[1] > 0 && b.before[0] === 0 && b.after[1] > b.before[1] && b.after[0] === 0 && b.next[1] === 0 && b.next[0] > 0,
        'page/TV ' + [b.before, b.after, b.next].map(function (x) { return x.join('/'); }).join(', '));
    });
  });
});

test('every move carries the number of its touch: one number for a swipe, its glide, a finger that rests and a swipe the phone cut; one more at each finger down, of any phone', function (name) {
  return world({ page: FRONT }).then(function (w) {
    var said = [];
    /* The numbers of the moves since the last look, the first touch as 0; with + when one of them glides. */
    function part(what) {
      var moves = w.page.of('move');
      var all = {};
      if (!said.length) { w.first = (moves[0] || {}).touch; }
      moves.forEach(function (m) { all[m.touch - w.first] = true; });
      said.push(what + ' ' + Object.keys(all).join('&') + (moves.length > 1 ? '' : ' too few moves') + (moves.some(function (m) { return m.glide; }) ? '+' : ''));
      w.whole = w.whole !== false && moves.every(function (m) { return typeof m.touch === 'number' && m.touch % 1 === 0; });
      w.page.events.length = 0;
    }
    swipe(w.phone, 0, 900, 5500, true);
    return wait(1700).then(function () { part('glide'); swipe(w.phone, 0, 500, 700, true); return wait(900); }).then(function () {
      part('swipe');
      /* A tap that moves nothing, then a finger that rests 600 ms on its way. */
      ns += 5e9;
      w.phone.touch(500, 500, 1, ns);
      w.phone.touch(500, 500, 4, ns + 50e6);
      w.at = swipe(w.phone, 0, 300, 700, false).at;
      return wait(600);
    }).then(function () {
      times(20, function (k) { w.phone.touch(300 + 20 * (k + 1), 500, 2, w.at + 600e6 + k * 16e6); });
      w.phone.touch(700, 500, 4, w.at + 940e6);
      return wait(900);
    }).then(function () {
      part('tap, then a rest');
      /* The phone cuts one swipe: the lift and the new touch have the same time. */
      w.at = swipe(w.phone, 0, 300, 700, true).at;
      w.phone.touch(100, 500, 1, w.at);
      times(20, function (k) { w.phone.touch(100 + 20 * (k + 1), 500, 2, w.at + (k + 1) * 16e6); });
      w.phone.touch(500, 500, 4, w.at + 21 * 16e6);
      return wait(900);
    }).then(function () { part('cut'); return rig.newPhone(w.tv); }).then(function (two) {
      w.two = two;
      swipe(two, 0, 500, 700, true);
      return wait(900);
    }).then(function () { part('the other phone'); swipe(w.phone, 0, 500, 700, true); return wait(900); }).then(function () {
      part('the first again');
      w.two.close();
      w.end();
      check(name, w.whole && said.join('; ') === 'glide 0+; swipe 1; tap, then a rest 3; cut 4; the other phone 5; the first again 6', said.join('; ') + (w.whole ? '' : '; not whole numbers'));
    });
  });
});

test('a glide that still runs, and moves that wait, stop when the front changes', function (name) {
  return Promise.all([world({ page: FRONT }), world({ page: HIDDEN })]).then(function (pair) {
    return Promise.all(pair.map(function (w, i) {
      swipe(w.phone, 0, 900, 5500, true);
      return wait(90).then(function () { return w.page.post({ front: i === 1 }); }).then(function () {
        w.at = rig.acts(w.page).length + w.keys.keys.length;
        return wait(1500);
      }).then(function () { w.later = rig.acts(w.page).length + w.keys.keys.length; w.end(); });
    })).then(function () {
      /* Undisturbed the same swipe gives far more. */
      return world({ page: FRONT });
    }).then(function (w) {
      swipe(w.phone, 0, 900, 5500, true);
      return wait(1700).then(function () {
        var whole = rig.acts(w.page).length;
        w.end();
        check(name, pair.every(function (p) { return p.at >= 1 && p.later === p.at; }) && whole > pair[0].at + 3,
          pair.map(function (p) { return p.at + ' then ' + p.later; }).join(', ') + '; undisturbed ' + whole);
      });
    });
  });
});

test('a button acts where it went down, once, when the front changes while it is held', function (name) {
  return world({ page: FRONT }).then(function (w) {
    w.phone.button(6, true);
    return wait(100).then(function () { return w.page.post({ front: false }); }).then(function () {
      w.phone.button(6, false);
      return wait(200);
    }).then(function () { w.end(); check(name, rig.short(rig.acts(w.page)) === 'ok' && w.keys.keys.length === 0, rig.short(rig.acts(w.page)) + ' / ' + rig.short(w.keys.keys)); });
  });
});

test('late events are dropped: a page that asks after 2.5 s does not get the presses, one after 1 s does', function (name) {
  return world({ page: FRONT }).then(function (w) {
    w.page.pause();
    w.phone.press(6);
    return wait(2500).then(function () { w.page.resume(); return wait(200); }).then(function () {
      w.first = rig.short(rig.acts(w.page));
      w.page.pause();
      w.phone.press(5);
      return wait(1000);
    }).then(function () { w.page.resume(); return wait(200); }).then(function () {
      w.end();
      check(name, w.first === 'nothing' && rig.short(rig.acts(w.page)) === 'back' && w.keys.keys.length === 0, w.first + ', then ' + rig.short(rig.acts(w.page)));
    });
  });
});

test('the program restarted: a new boot, the same page goes on, the token of the TV and the speed are kept', function (name) {
  var keys = rig.fakeKeys('idle');
  var next = rig.fakeKeys('idle');
  return world({ page: { front: true, settings: { speed: 1.35 } }, keys: keys }).then(function (w) {
    keys.options.saveToken('TVTOKEN-1234567');
    return w.tv.status().then(function (s) {
      var kept = JSON.parse(fs.readFileSync(w.tv.file, 'utf8'));
      var mode = (fs.statSync(w.tv.file).mode & 511).toString(8);
      var raw = w.tv.raw;
      w.phone.close();
      w.tv.stop();
      return rig.startService({ keys: next, file: w.tv.file, appPort: w.tv.appPort, appToken: w.tv.appToken, phoneSeed: w.tv.phoneSeed }).then(function (tv) {
        return Promise.all([rig.newPhone(tv), until(function () { return w.page.boots.length === 2; })]).then(function (got) {
          var phone = got[0];
          return wait(300).then(function () {
            w.page.events.length = 0;
            phone.press(6);
            return wait(200);
          }).then(function () { return tv.status(); }).then(function (after) {
            w.page.kill();
            phone.close();
            tv.stop();
            check(name, w.page.boots.length === 2 && w.page.boots[0] !== w.page.boots[1] && rig.short(rig.acts(w.page)) === 'ok' && next.token === 'TVTOKEN-1234567' && after.remote.speed === 1.35,
              w.page.boots.length + ' boots, then ' + rig.short(rig.acts(w.page)) + ', speed ' + after.remote.speed);
            check('the token of the TV and the speed are in the file of the pairing, readable by the program only, and never in the status',
              kept.tvToken === 'TVTOKEN-1234567' && kept.speed === 1.35 && kept.phones.length === 1 && mode === '600' && s.remote.speed === 1.35 &&
              raw.indexOf('TVTOKEN') < 0 && tv.raw.indexOf('TVTOKEN') < 0 && raw.indexOf(w.tv.appToken) < 0, 'mode ' + mode);
          });
        });
      });
    });
  });
});

test('the speed the page sets is written to the file by itself, and the next start uses it', function (name) {
  return world({ page: FRONT }).then(function (w) {
    return w.page.post({ settings: { speed: 0.75 } }).then(function () { return wait(100); }).then(function () {
      var kept = JSON.parse(fs.readFileSync(w.tv.file, 'utf8')).speed;
      w.end();
      return rig.startService({ keys: rig.fakeKeys('idle'), file: w.tv.file, phoneSeed: w.tv.phoneSeed }).then(function (tv) {
        return tv.status().then(function (s) {
          tv.stop();
          check(name, kept === 0.75 && s.remote.speed === 0.75, 'in the file ' + kept + ', after the restart ' + s.remote.speed);
        });
      });
    });
  });
});

/* Every text of the status but the three fields that exist to show the typed text and the code (this device
   only, with the token); the times of day are cut, a code could look like a part of one. */
function logged(s) {
  var out = [];
  (function walk(v, name) {
    if (typeof v === 'string') { out.push(v.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '')); return; }
    if (v && typeof v === 'object') { Object.keys(v).forEach(function (k) { if (name || ['text', 'submitted', 'code'].indexOf(k) < 0) { out.push(k); walk(v[k], k); } }); }
  }(s, ''));
  return out;
}
/* What the program prints while fn runs, and is not a test's own line. */
function printed(fn) {
  var out = [];
  var real = [process.stdout.write, process.stderr.write];
  function back() { process.stdout.write = real[0]; process.stderr.write = real[1]; }
  process.stdout.write = process.stderr.write = function (d) { out.push(String(d)); return true; };
  return fn().then(function (v) { back(); return { value: v, lines: out }; }, function (e) { back(); throw e; });
}
test('typed text, the pairing code and tokens, right or refused, are in no log: not in the errors, the trace, what is printed or the file', function (name) {
  return printed(function () {
    return world({ page: { front: true, field: { open: true, text: '' } } }).then(function (w) {
      var second = rig.connectPhone(w.tv);
      var wrong = 'refused-token-5d1e';
      return w.phone.ask('_tiStart').then(function () {
        w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('zebrawort') }, 1);
        w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('\n') }, 1);
        return until(function () { return w.page.of('submit').length; });
      }).then(function () { return second.startPairing(); }).then(function () {
        return until(function () { return w.page.of('code').length; });
      }).then(function () {
        return Promise.all([rig.ask(w.tv.appPort, 'GET', '/events?token=' + wrong + '&boot=&after=0'),
          rig.ask(w.tv.appPort, 'POST', '/state?token=' + wrong, '{"front":true}')]);
      }).then(function (refused) {
        return w.tv.status().then(function (s) {
          var all = { zebrawort: 'the typed text', 'refused-token': 'the refused token' };
          var code = (w.page.of('code')[0] || {}).code;
          var file = fs.readFileSync(w.tv.file, 'utf8');
          var text = s.text;
          all[w.tv.appToken] = 'the page\'s token';
          second.close();
          w.end();
          return { log: logged(s), file: file, all: all, code: code, worked: refused.every(function (r) { return r.status === 403; }) && /^\d{4}$/.test(code) && s.code === code && text === 'zebrawort' && s.trace.length > 3 };
        });
      });
    });
  }).then(function (r) {
    var v = r.value;
    var places = { status: v.log.join('\n'), printed: r.lines.join('\n'), file: v.file };
    var found = [];
    Object.keys(places).forEach(function (where) {
      Object.keys(v.all).forEach(function (secret) { if (places[where].indexOf(secret) >= 0) { found.push(v.all[secret] + ' in: ' + where); } });
      if (where !== 'file' && new RegExp('(^|\\D)' + v.code + '(\\D|$)').test(places[where])) { found.push('the code in: ' + where); }
    });
    check(name, v.worked && !found.length, (v.worked ? '' : 'the scene did not play; ') + (found.join(', ') || v.log.length + ' texts of the status read'));
  });
});

test('a wrong token tells the page nothing and moves nothing', function (name) {
  return world({ page: null }).then(function (w) {
    return rig.ask(w.tv.appPort, 'POST', '/state?token=wrong', '{"front":true}').then(function (a) {
      return rig.ask(w.tv.appPort, 'GET', '/events?token=wrong&boot=&after=0').then(function (b) {
        w.phone.press(6);
        return wait(200).then(function () {
          w.end();
          check(name, a.status === 403 && b.status === 403 && b.body === '' && rig.short(w.keys.keys) === 'ok', a.status + ' ' + b.status + ', OK went to the TV: ' + rig.short(w.keys.keys));
        });
      });
    });
  });
});

/* ---- text, the field and the code ---- */
test('text both ways; the phone has a keyboard only while the page has a field open', function (name) {
  return world({ page: FRONT }).then(function (w) {
    function field(m) { return m && m._c && m._c._tiD ? 'open:' + (rig.archived(m._c._tiD).text || '') : 'closed'; }
    function newest() { var e = w.phone.got.filter(function (m) { return m._i === '_tiStarted' || m._i === '_tiStopped'; }); return e.length ? (e[e.length - 1]._i === '_tiStopped' ? 'closed' : field(e[e.length - 1])) : 'none'; }
    var seen = [];
    return w.phone.ask('_tiStart').then(function (a) {
      seen.push(field(a));
      return w.page.post({ field: { open: true, text: 'st' } });
    }).then(function () { return wait(100); }).then(function () {
      seen.push(newest());
      w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('a') }, 1);
      return wait(150);
    }).then(function () {
      w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('r') }, 1);
      return wait(150);
    }).then(function () {
      seen.push(w.page.of('text').map(function (e) { return e.text; }).join(','));
      return w.page.post({ field: { open: true, text: 'star wars' } });
    }).then(function () { return wait(100); }).then(function () {
      seen.push(newest());
      w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('\n') }, 1);
      return wait(150);
    }).then(function () {
      seen.push(w.page.of('submit').map(function (e) { return e.text; }).join(','));
      return w.page.post({ field: { open: false } });
    }).then(function () { return wait(100); }).then(function () {
      seen.push(newest());
      return w.quiet();
    }).then(function (errors) {
      w.end();
      check(name, same(seen, ['closed', 'open:st', 'sta,star', 'open:star wars', 'star wars', 'closed']) && errors === '', seen.join(' | ') + errors);
    });
  });
});

test('an older text the page repeats does not undo what was typed since; a text of its own does count', function (name) {
  return world({ page: { front: true, field: { open: true, text: '' } } }).then(function (w) {
    return w.phone.ask('_tiStart').then(function () {
      w.page.pause();
      ['a', 'b', 'c'].forEach(function (c) { w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed(c) }, 1); });
      return wait(150);
    }).then(function () { return w.page.post({ field: { open: true, text: 'a' } }); }).then(function () {
      w.first = w.tv.service.textInput.state().text;
      w.page.resume();
      return until(function () { return w.page.of('text').length; });
    }).then(function () { return wait(100); }).then(function () {
      w.got = w.page.of('text').map(function (e) { return e.text; }).join();
      return w.page.post({ field: { open: true, text: 'a' } });
    }).then(function () {
      var last = w.tv.service.textInput.state().text;
      w.end();
      check(name, w.first === 'abc' && w.got === 'abc' && last === 'a', w.first + ', the page got ' + w.got + ', then its own ' + last);
    });
  });
});

test('the pairing code reaches the page, a page that starts later too, and is taken away', function (name) {
  return world({ page: FRONT }).then(function (w) {
    var second = rig.connectPhone(w.tv);
    return second.startPairing().then(function () { return until(function () { return w.page.of('code').length; }); }).then(function () {
      return w.tv.status();
    }).then(function (s) {
      var code = (w.page.of('code')[0] || {}).code;
      w.page.kill();
      var page = rig.openPage(w.tv.appPort, w.tv.appToken, FRONT);
      return until(function () { return page.of('code').length; }).then(function () {
        second.close();
        return until(function () { return page.of('code').length === 2; });
      }).then(function () {
        page.kill();
        w.end();
        check(name, /^[0-9]{4}$/.test(code) && s.code === code && page.of('code').length === 2 && page.of('code')[0].code === code && page.of('code')[1].code === null,
          page.of('code').length + ' events');
      });
    });
  });
});

test('the speed the page sets counts for the next swipe: a calm one gives 3, 4 and 6 steps', function (name) {
  /* By hand, from lib/NOTES.md: the finger goes 720 units at a calm pace, so no gain. The first step comes at 85, each
     further one 170 later, and the speed multiplies the way.
     0.75: 540 units, steps at 85 255 425. 1: 720 units, also 595. 1.35: 972 units, also 765 935. So 3, 4 and 6. */
  var rows = rig.gestures(1);
  return Promise.all([0.75, 1, 1.35].map(function (speed) {
    return world({ page: { front: true, settings: { speed: 1 } } }).then(function (w) {
      return w.page.post({ settings: { speed: speed } }).then(function () { return rig.play(w.phone, rows); }).then(function () {
        w.end();
        return rig.short(rig.acts(w.page));
      });
    });
  })).then(function (got) { check(name, got.join(', ') === 'right*3, right*4, right*6', got.join(', ')); });
});

/* ---- the states of Addition 1 ---- */
test('the speed is told to the page: at its start, when it is set, and when the page comes to the front', function (name) {
  return rig.startService({}).then(function (tv) {
    var page = rig.openPage(tv.appPort, tv.appToken, FRONT);
    function speeds() { return page.of('settings').map(function (e) { return e.speed; }).join(' '); }
    return until(function () { return page.of('settings').length; }, 2000).then(function () { return wait(150); }).then(function () {
      var start = speeds();
      page.events.length = 0;
      return page.post({ settings: { speed: 0.75 } }).then(function () { return wait(100); }).then(function () {
        var set = speeds();
        page.events.length = 0;
        return page.post({ front: true }).then(function () { return wait(100); }).then(function () {
          var again = page.events.map(function (e) { return e.type; }).sort().join(' ');
          page.kill();
          tv.stop();
          check(name, /^1( 1)*$/.test(start) && set === '0.75' && again === 'code settings tvkeys' && speeds() === '0.75', 'start ' + start + ', set ' + set + ', again ' + again + ' ' + speeds());
        });
      });
    });
  });
});

test('front true again and again with nothing changed: the same code each time and never null between, no new code, the glide goes on', function (name) {
  return world({ page: FRONT }).then(function (w) {
    var second;
    function moves() { return w.page.of('move').length; }
    second = rig.connectPhone(w.tv);
    return second.startPairing().then(function () {
      return until(function () { return w.page.of('code').length; });
    }).then(function () {
      swipe(w.phone, 0, 900, 4000, true);
      return wait(1500);
    }).then(function () {
      w.undisturbed = moves();
      w.page.events.length = 0;
      swipe(w.phone, 0, 900, 4000, true);
      return times(5, function () { return 0; }).reduce(function (p) {
        return p.then(function () { return w.page.post({ front: true }); }).then(function () { return wait(60); });
      }, Promise.resolve());
    }).then(function () { return wait(1500); }).then(function () { return w.tv.status(); }).then(function (s) {
      var codes = w.page.of('code').map(function (e) { return e.code; });
      var states = w.page.of('code', 'tvkeys', 'settings').length;
      var glided = moves();
      second.close();
      w.end();
      check(name, /^[0-9]{4}$/.test(s.code) && codes.length === 5 && codes.every(function (c) { return c === s.code; }) && states === 15 && w.undisturbed > 1 && glided === w.undisturbed,
        codes.length + ' code events, all the shown one: ' + codes.every(function (c) { return c === s.code; }) + '; ' + states + ' states; moves ' + w.undisturbed + ' and ' + glided);
    });
  });
});
test('a code is shown, the page is hidden, the code ends, the page comes back: it gets code null', function (name) {
  return world({ page: FRONT }).then(function (w) {
    var second = rig.connectPhone(w.tv);
    return second.startPairing().then(function () { return until(function () { return w.page.of('code').length; }); }).then(function () {
      w.shown = w.page.of('code')[0].code;
      return w.page.post({ front: false });
    }).then(function () {
      w.page.pause();
      return wait(200);
    }).then(function () {
      second.close();
      return wait(3300);
    }).then(function () {
      w.page.events.length = 0;
      w.page.resume();
      return w.page.post({ front: true });
    }).then(function () { return wait(200); }).then(function () {
      var codes = w.page.of('code').map(function (e) { return e.code; });
      w.end();
      check(name, /^[0-9]{4}$/.test(w.shown) && codes.length > 0 && codes.every(function (c) { return c === null; }), JSON.stringify(codes));
    });
  });
});

test('a second onRequest opens no second listener and drops no phone', function (name) {
  var net = require('net');
  var http = require('http');
  return world({ page: FRONT }).then(function (w) {
    var real = [net.createServer, http.createServer];
    var made = 0;
    net.createServer = function () { made += 1; return real[0].apply(net, arguments); };
    http.createServer = function () { made += 1; return real[1].apply(http, arguments); };
    w.tv.service.onRequest();
    w.tv.service.onStart();
    net.createServer = real[0];
    http.createServer = real[1];
    return wait(300).then(function () {
      w.phone.press(6);
      return wait(150);
    }).then(function () { return w.tv.status(); }).then(function (s) {
      var boots = w.page.boots.length;
      w.end();
      check(name, made === 0 && !w.phone.closed && boots === 1 && rig.short(rig.acts(w.page)) === 'ok' && s.counters.openConnections === 1 && s.errors.length === 0,
        made + ' listeners made, ' + s.counters.openConnections + ' phone, ' + boots + ' boot, then ' + rig.short(rig.acts(w.page)));
    });
  });
});

/* ---- two phones ---- */
test('two phones: either acts, and one does not break the swipe or the hold of the other', function (name) {
  return world({ page: FRONT }).then(function (w) {
    var rows = rig.gestures(1);
    return rig.newPhone(w.tv).then(function (two) {
      rig.play(w.phone, rows);
      /* Meanwhile the other touches, lifts, and presses OK. */
      return wait(150).then(function () {
        two.touch(500, 500, 1, 1e9);
        two.touch(505, 500, 2, 1.02e9);
        two.press(6);
        return wait(150);
      }).then(function () { two.touch(500, 500, 1, 2e9); two.touch(500, 500, 4, 2.02e9); two.press(5); return wait(1500); }).then(function () {
        var got = rig.acts(w.page);
        var moves = got.filter(function (a) { return a === 'right'; }).length;
        w.page.events.length = 0;
        two.button(6, true);
        return wait(200).then(function () { w.phone.press(5); return wait(700); }).then(function () {
          two.button(6, false);
          return wait(100);
        }).then(function () {
          var second = rig.short(rig.acts(w.page));
          two.close();
          w.end();
          check(name, moves >= 2 && got.length === moves + 2 && got.indexOf('ok') >= 0 && got.indexOf('back') >= 0 && second === 'back HOLD ok', rig.short(got) + '; then ' + second);
        });
      });
    });
  });
});

/* ---- a part that fails ---- */
function thrower(real, where) {
  /* Works, but every call of what it returns throws. */
  return { create: function (o) {
    if (where === 'create') { throw new Error('planted'); }
    var made = real.create(o);
    var out = {};
    Object.keys(made).forEach(function (k) { out[k] = typeof made[k] === 'function' && k !== 'stop' ? function () { throw new Error('planted'); } : made[k]; });
    return out;
  }, monotonic: real.monotonic, BUTTONS: real.BUTTONS };
}
[['remote.js', 'create'], ['applink.js', 'create'], ['applink.js', 'call'], ['nowplaying.js', 'create'], ['nowplaying.js', 'call'], ['tvkeys.js', 'create'], ['tvkeys.js', 'call'],
  ['trackpad.js', 'create'], ['trackpad.js', 'call'], ['port', 'taken']].forEach(function (c) {
  test('when ' + c.join(' ') + ' fails, pairing and typing go on and the status tells it', function (name) {
    var parts = {};
    var other = null;
    var keys = rig.fakeKeys();
    if (c[0] === 'tvkeys.js') { keys.broken = c[1]; } else if (c[0] !== 'port') { parts[c[0]] = thrower(rig.lib(c[0]), c[1]); }
    return rig.freePort().then(function (port) {
      if (c[0] !== 'port') { return port; }
      other = require('net').createServer();
      return new Promise(function (done) { other.listen(port, '127.0.0.1', function () { done(port); }); });
    }).then(function (port) { return rig.startService({ keys: keys, parts: parts, noApp: true, appPort: port }); }).then(function (tv) {
      var code;
      return rig.newPhone(tv).then(function (phone) {
        phone.send('_interest', { _regEvents: ['MediaControlStatus', 'NowPlayingInfo', '_iMC'] }, 1);
        swipe(phone, 0, 500, 1000, true);
        phone.press(6);
        phone.press(8);
        tv.service.setFieldOpen(true, '');
        return phone.ask('MediaControlCommand', { MediaControlCommand: 7, MessageKeySkipSeconds: 10 }).then(function () { return phone.ask('_tiStart'); }).then(function (a) {
          phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('hello') }, 1);
          return phone.ask('FetchMediaControlStatus').then(function (f) { return !!a._c._tiD && f._c.MediaControlFlags === 256; });
        }).then(function (answered) {
          var second = rig.connectPhone(tv);
          return second.startPairing().then(function (m2) { return tv.status().then(function (s) { code = !m2[7] && /^[0-9]{4}$/.test(s.code); second.close(); return s; }); }).then(function (s) {
            var told = s.errors.join(' | ');
            var states = phone.events('MediaControlStatus').length;
            phone.close();
            tv.stop();
            if (other) { other.close(); }
            check(name, answered && phone.verified && states === 1 && code && tv.texts.join() === 'hello' && (c[0] === 'port' ? /applink port: EADDRINUSE/ : /planted/).test(told),
              'typed ' + tv.texts.join() + ', code ' + code + ', told: ' + told.slice(25, 90));
          });
        });
      });
    });
  });
});

/* ---- the real drivers/samsung.js against its stand-in TV ---- */
test('with the real keys module and its stand-in TV: one question, home after Allow, volume; the token outlives a restart', function (name) {
  var clock = { now: rig.now, setTimeout: setTimeout, clearTimeout: clearTimeout };
  var set;
  function keys() { return rig.short(set.keys.map(function (k) { return k.key; })); }
  function state(tv, is) {
    return until(function () { tv.status().then(function (s) { tv.keysState = (s.remote || {}).tvkeys; }); return tv.keysState === is; }, 8000);
  }
  return new Promise(function (done) { require('./tv-stand-in.js').create({ clock: clock }, done); }).then(function (made) {
    set = made;
    set.showAfter = 200;
    set.answerAfter = 200;
    return world({ page: FRONT, keys: 'real', tvPort: set.port });
  }).then(function (w) {
    w.phone.press(8);
    return wait(300).then(function () {
      w.before = set.requests.length;
      w.phone.button(7, true);
      return wait(750);
    }).then(function () {
      w.phone.button(7, false);
      return until(set.question);
    }).then(function () {
      set.allow();
      return state(w.tv, 'ready');
    }).then(function (ready) {
      w.ready = ready;
      /* The home menu is closed again: OK is the page's. */
      return w.page.post({ front: true });
    }).then(function () {
      w.phone.press(8);
      w.phone.press(6);
      return until(function () { return set.keys.length === 2; });
    }).then(function () { return wait(100); }).then(function () {
      w.first = keys();
      w.page.kill();
      w.phone.close();
      w.tv.stop();
      return wait(200);
    }).then(function () {
      return rig.startService({ keys: 'real', tvPort: set.port, file: w.tv.file, phoneSeed: w.tv.phoneSeed });
    }).then(function (tv) {
      return state(tv, 'ready').then(function (again) {
        return rig.newPhone(tv).then(function (phone) {
          /* No page: everything goes to the TV. */
          swipe(phone, 0, 300, 700, true);
          phone.press(5);
          phone.press(7);
          return until(function () { return set.keys.length === 5; }).then(function () {
            var name1 = new Buffer(set.requests[0].name, 'base64').toString();
            var secret = tv.raw.indexOf(set.tokens[0]) >= 0 || w.tv.raw.indexOf(set.tokens[0]) >= 0;
            phone.close();
            tv.stop();
            set.close();
            check(name, w.before === 0 && w.ready && w.first === 'KEY_HOME KEY_VOLUP' && again && set.questions === 1 && keys() === 'KEY_HOME KEY_VOLUP KEY_RIGHT KEY_RETURN KEY_HOME' && !secret,
              set.questions + ' question(s) for "' + name1 + '", ' + keys() + ', token in the status: ' + secret);
          });
        });
      });
    });
  });
});

/* ---- the TV's home menu over the app: the page may still say that it is in front ---- */
function holdTv(phone) { phone.button(7, true); return wait(750).then(function () { phone.button(7, false); return wait(80); }); }
function swipeOkBack(phone) {
  swipe(phone, 0, 200, 700, true);
  return wait(150).then(function () { phone.press(6); phone.press(5); return wait(150); });
}
test('after TV held, swipes and buttons go to the TV until the page says front true again; a video, a field or the speed does not end it', function (name) {
  return world({ page: FRONT }).then(function (w) {
    var said = [];
    function part() {
      said.push(rig.short(rig.acts(w.page)) + ' / ' + rig.short(w.keys.keys));
      w.page.events.length = 0;
      w.keys.keys.length = 0;
    }
    return swipeOkBack(w.phone).then(part).then(function () { return holdTv(w.phone); }).then(function () { return swipeOkBack(w.phone); }).then(part).then(function () {
      return w.page.post({ video: { playing: true, position: 5, duration: 100, title: 'A film' }, field: { open: false, text: '' }, settings: { speed: 1 } });
    }).then(function () { return swipeOkBack(w.phone); }).then(function () { w.phone.press(14); w.phone.press(8); w.phone.press(7); return wait(100); }).then(part).then(function () {
      return w.page.post({ front: true });
    }).then(function () { return swipeOkBack(w.phone); }).then(part).then(w.quiet).then(function (errors) {
      w.end();
      check(name, same(said, ['right ok back / nothing', 'nothing / home right ok back', 'nothing / right ok back playpause volup home', 'right ok back / nothing']) && errors === '', said.join('; ') + errors);
    });
  });
});
test('after TV held, skip and subtitles do nothing until the page says front true again: the TV has no such key', function (name) {
  return world({ page: FRONT }).then(function (w) {
    var said = [];
    function skipAndText() {
      return w.phone.ask('MediaControlCommand', { MediaControlCommand: 7, MessageKeySkipSeconds: 10 }).then(function () {
        return w.phone.ask('ToggleCaptions', { CaptionsEnabled: 'YES' });
      }).then(function (last) {
        return wait(200).then(function () {
          said.push(rig.short(rig.acts(w.page)) + ' / ' + rig.short(w.keys.keys) + ' / ' + JSON.stringify(last._c));
          w.page.events.length = 0;
          w.keys.keys.length = 0;
        });
      });
    }
    return skipAndText().then(function () { return holdTv(w.phone); }).then(function () { w.keys.keys.length = 0; return skipAndText(); }).then(function () {
      return w.page.post({ front: true });
    }).then(skipAndText).then(w.quiet).then(function (errors) {
      w.end();
      check(name, same(said, ['skip 10 subtitles true / nothing / {}', 'nothing / nothing / {}', 'skip 10 subtitles true / nothing / {}']) && errors === '', said.join('; ') + errors);
    });
  });
});
test('after TV held, a page that was hidden and is shown again has the swipes again', function (name) {
  return world({ page: FRONT }).then(function (w) {
    return holdTv(w.phone).then(function () { return w.page.post({ front: false }); }).then(function () { return swipeOkBack(w.phone); }).then(function () {
      return w.page.post({ front: true });
    }).then(function () { return swipeOkBack(w.phone); }).then(function () {
      var got = rig.short(rig.acts(w.page)) + ' / ' + rig.short(w.keys.keys);
      w.end();
      check(name, got === 'right ok back / home right ok back', got);
    });
  });
});
test('TV held where the TV does not permit the keys: no menu came, so the swipes stay with the page', function (name) {
  return world({ page: FRONT, keys: rig.fakeKeys('idle') }).then(function (w) {
    return holdTv(w.phone).then(function () { w.keys.enter('refused'); return swipeOkBack(w.phone); }).then(function () {
      w.keys.enter('ready');
      return swipeOkBack(w.phone);
    }).then(function () {
      var got = rig.short(rig.acts(w.page)) + ' / ' + rig.short(w.keys.keys);
      w.end();
      check(name, got === 'right ok back right ok back / home', got);
    });
  });
});
test('TV held while the question is already open: that home key never goes out, so the swipes stay with the page', function (name) {
  return world({ page: FRONT, keys: rig.fakeKeys('idle') }).then(function (w) {
    return w.page.post({ ask: true }).then(function () { return holdTv(w.phone); }).then(function () {
      w.keys.enter('ready');
      return swipeOkBack(w.phone);
    }).then(function () {
      var got = rig.short(rig.acts(w.page)) + ' / ' + rig.short(w.keys.keys);
      w.end();
      check(name, w.keys.asks === 1 && got === 'right ok back / home', 'asked ' + w.keys.asks + '; ' + got);
    });
  });
});
test('with the stand-in TV: TV held, Allow, home; then the swipe is the TV\'s key until the page says front true', function (name) {
  var clock = { now: rig.now, setTimeout: setTimeout, clearTimeout: clearTimeout };
  var set;
  function keys() { return rig.short(set.keys.map(function (k) { return k.key; })); }
  return new Promise(function (done) { require('./tv-stand-in.js').create({ clock: clock }, done); }).then(function (made) {
    set = made;
    set.showAfter = 100;
    set.answerAfter = 100;
    return world({ page: FRONT, keys: 'real', tvPort: set.port });
  }).then(function (w) {
    return holdTv(w.phone).then(function () { return until(set.question); }).then(function () {
      set.allow();
      return until(function () { return set.keys.length === 1; });
    }).then(function () { return swipeOkBack(w.phone); }).then(function () {
      return until(function () { return set.keys.length === 4; }, 2000);
    }).then(function () {
      w.menu = rig.short(rig.acts(w.page)) + ' / ' + keys();
      return w.page.post({ front: true });
    }).then(function () { return swipeOkBack(w.phone); }).then(function () { return wait(300); }).then(function () {
      var after = rig.short(rig.acts(w.page)) + ' / ' + keys();
      w.end();
      set.close();
      check(name, w.menu === 'nothing / KEY_HOME KEY_RIGHT KEY_ENTER KEY_RETURN' && after === 'right ok back / KEY_HOME KEY_RIGHT KEY_ENTER KEY_RETURN', w.menu + '; then ' + after);
    });
  });
});

/* A stand-in TV with a home menu, and a page that follows Addition 2: of the keys the TV gets, only those
   pressed while no menu is open reach the page, and at such an arrow, OK or Back it POSTs front true, at most
   once a second. says: the page also tells that it is hidden and shown. OK in the menu opens another app. */
function menuWorld(says) {
  var clock = { now: rig.now, setTimeout: setTimeout, clearTimeout: clearTimeout };
  var m = { over: '', reached: 0, posts: 0 };
  var seen = 0;
  var last = -1e9;
  function post(front) { if (says) { m.page.post({ front: front }); } }
  function key(k) {
    if (k === 'KEY_HOME') { m.over = m.over === 'menu' ? '' : 'menu'; post(m.over === ''); return; }
    if (m.over === 'menu') {
      if (k === 'KEY_RETURN') { m.over = ''; post(true); }
      if (k === 'KEY_ENTER') { m.over = 'another app'; }
      return;
    }
    if (m.over || !/^KEY_(LEFT|RIGHT|UP|DOWN|ENTER|RETURN)$/.test(k)) { return; }
    m.reached += 1;
    if (rig.now() - last >= 1000) { last = rig.now(); m.posts += 1; m.page.post({ front: true }); }
  }
  return new Promise(function (done) { require('./tv-stand-in.js').create({ clock: clock }, done); }).then(function (made) {
    m.set = made;
    made.showAfter = 100;
    made.answerAfter = 100;
    return world({ page: FRONT, keys: 'real', tvPort: made.port });
  }).then(function (w) {
    m.phone = w.phone;
    m.page = w.page;
    m.look = setInterval(function () { while (seen < m.set.keys.length) { key(m.set.keys[seen].key); seen += 1; } }, 5);
    m.end = function () { clearInterval(m.look); w.end(); m.set.close(); };
    /* What came since the last look: page / TV. */
    m.part = function () {
      var from = m.from || 0;
      var text = rig.short(rig.acts(w.page)) + ' / ' + rig.short(m.set.keys.slice(from).map(function (k) { return k.key.slice(4); }));
      m.from = m.set.keys.length;
      w.page.events.length = 0;
      return text;
    };
    return holdTv(w.phone).then(function () { return until(m.set.question); }).then(function () {
      m.set.allow();
      return until(function () { return m.over === 'menu'; });
    }).then(function () { m.part(); return m; });
  });
}
function right(m) { swipe(m.phone, 0, 200, 700, true); return wait(300).then(m.part); }
function pressed(m, code) { m.phone.press(code); return wait(300).then(m.part); }
[true, false].forEach(function (says) {
  var who = says ? 'a page that says front false' : 'a page that never says front false';
  test('the menu opened and closed with Back, over ' + who, function (name) {
    return menuWorld(says).then(function (m) {
      var got = [];
      function note(t) { got.push(t); }
      return right(m).then(note).then(function () { return right(m); }).then(note).then(function () {
        m.quiet = m.posts;
        return pressed(m, 5);
      }).then(note).then(function () { return right(m); }).then(note).then(function () { return right(m); }).then(note).then(function () {
        m.end();
        check(name, m.quiet === 0 && m.over === '' && same(got, ['nothing / RIGHT', 'nothing / RIGHT', 'nothing / RETURN',
          says ? 'right / nothing' : 'nothing / RIGHT', 'right / nothing']) && m.reached === (says ? 0 : 1), got.join('; ') + '; keys that reached the page: ' + m.reached);
      });
    });
  });
  test('the menu opened and another app chosen, over ' + who, function (name) {
    return menuWorld(says).then(function (m) {
      var got = [];
      function note(t) { got.push(t); }
      return right(m).then(note).then(function () { return pressed(m, 6); }).then(note).then(function () { return right(m); }).then(note).then(function () {
        return pressed(m, 5);
      }).then(note).then(function () {
        m.quiet = m.posts;
        /* The app is opened again: it is shown, or only gets the keys again. */
        m.over = '';
        return says ? m.page.post({ front: true }) : null;
      }).then(function () { return right(m); }).then(note).then(function () { return right(m); }).then(note).then(function () {
        m.end();
        check(name, m.quiet === 0 && same(got, ['nothing / RIGHT', 'nothing / ENTER', 'nothing / RIGHT', 'nothing / RETURN',
          says ? 'right / nothing' : 'nothing / RIGHT', 'right / nothing']), got.join('; '));
      });
    });
  });
});
test('the page silent for over 3 s under the menu, then asking again without a word: still the TV\'s', function (name) {
  return world({ page: FRONT }).then(function (w) {
    return holdTv(w.phone).then(function () { w.page.pause(); return wait(3300); }).then(function () { w.page.resume(); return wait(200); }).then(function () {
      return swipeOkBack(w.phone);
    }).then(function () {
      var got = rig.short(rig.acts(w.page)) + ' / ' + rig.short(w.keys.keys);
      w.end();
      check(name, got === 'nothing / home right ok back', got);
    });
  });
});

test('the menu closed with a TV press: the next arrow is still the TV\'s, it reaches the page, and the swipe after it is the page\'s', function (name) {
  return menuWorld(false).then(function (m) {
    var got = [];
    function note(t) { got.push(t); }
    return pressed(m, 7).then(note).then(function () { return right(m); }).then(note).then(function () { return right(m); }).then(note).then(function () {
      m.end();
      check(name, m.reached === 1 && same(got, ['nothing / HOME', 'nothing / RIGHT', 'right / nothing']), got.join('; ') + '; keys that reached the page: ' + m.reached);
    });
  });
});

/* ---- the permission, asked by the first press outside the app ---- */
/* The stand-in at 127.0.0.1, and a phone with a page that tells what is given. */
function asking(page, more) {
  var clock = { now: rig.now, setTimeout: setTimeout, clearTimeout: clearTimeout };
  var set;
  return new Promise(function (done) { require('./tv-stand-in.js').create({ clock: clock }, done); }).then(function (made) {
    var give = { page: page, keys: 'real', tvPort: made.port };
    set = made;
    set.showAfter = 100;
    set.answerAfter = 100;
    Object.keys(more || {}).forEach(function (k) { give[k] = more[k]; });
    return world(give);
  }).then(function (w) {
    w.set = set;
    w.sent = function () { return rig.short(set.keys.map(function (k) { return k.key; })); };
    w.finish = function () { w.end(); set.close(); };
    return w;
  });
}
[[6, 'OK', 'KEY_ENTER'], [5, 'Back', 'KEY_RETURN'], [7, 'TV', 'KEY_HOME']].forEach(function (b) {
  test('outside the app, never asked: a swipe and volume do not ask, ' + b[1] + ' asks once and acts after Allow', function (name) {
    return asking(HIDDEN).then(function (w) {
      var set = w.set;
      swipe(w.phone, 0, 300, 700, true);
      w.phone.press(8);
      w.phone.press(18);
      return wait(400).then(function () {
        w.before = set.requests.length;
        w.phone.press(b[0]);
        return until(set.question, 2000);
      }).then(function () {
        w.phone.press(6);
        w.phone.press(5);
        return wait(200);
      }).then(function () {
        set.allow();
        return until(function () { return set.keys.length; }, 2000);
      }).then(function () { w.phone.press(6); return until(function () { return set.keys.length === 2; }, 2000); }).then(function () {
        w.finish();
        check(name, w.before === 0 && set.requests.length === 1 && w.sent() === b[2] + (b[2] === 'KEY_ENTER' ? '*2' : ' KEY_ENTER'), 'before the press ' + w.before + ', in all ' + set.requests.length + ' request(s); ' + w.sent());
      });
    });
  });
});
test('in the app, never asked: OK, Back and TV do not ask', function (name) {
  return asking(FRONT).then(function (w) {
    [6, 5, 7].forEach(function (c) { w.phone.press(c); });
    return wait(500).then(function () {
      w.finish();
      check(name, w.set.requests.length === 0 && rig.short(rig.acts(w.page)) === 'ok back tv', w.set.requests.length + ' request(s); ' + rig.short(rig.acts(w.page)));
    });
  });
});
test('a press that began in the app and ends outside it does not ask', function (name) {
  return asking(FRONT).then(function (w) {
    w.phone.button(6, true);
    return wait(60).then(function () { return w.page.post({ front: false }); }).then(function () { w.phone.button(6, false); return wait(500); }).then(function () {
      w.finish();
      check(name, w.set.requests.length === 0, w.set.requests.length + ' request(s)');
    });
  });
});
test('a press that began outside the app and ends in it does not ask', function (name) {
  return asking(HIDDEN).then(function (w) {
    w.phone.button(6, true);
    return wait(60).then(function () { return w.page.post({ front: true }); }).then(function () { w.phone.button(6, false); return wait(500); }).then(function () {
      w.finish();
      check(name, w.set.requests.length === 0 && rig.short(rig.acts(w.page)) === 'nothing', w.set.requests.length + ' request(s); ' + rig.short(rig.acts(w.page)));
    });
  });
});
test('just started, the page in front has not reached the program yet: OK, Back and TV ask nothing; once a page has told where it is, OK outside asks', function (name) {
  return asking(null).then(function (w) {
    var said = [];
    var page;
    function presses(what) {
      [6, 5, 7].forEach(function (c) { w.phone.press(c); });
      return wait(400).then(function () { said.push(what + ' ' + w.set.requests.length); });
    }
    return presses('no page').then(function () {
      return rig.ask(w.tv.appPort, 'GET', '/events?token=' + w.tv.appToken + '&boot=&after=0');
    }).then(function () { return presses('a page that asked only'); }).then(function () {
      page = rig.openPage(w.tv.appPort, w.tv.appToken, FRONT);
      return until(function () { return page.of('tvkeys').length; }, 2000);
    }).then(function () { return presses('in front'); }).then(function () {
      return page.post({ front: false });
    }).then(function () { return presses('hidden'); }).then(function () {
      page.kill();
      w.finish();
      check(name, said.join() === 'no page 0,a page that asked only 0,in front 0,hidden 1' && rig.short(rig.acts(page)) === 'ok back tv', said.join() + '; the page got ' + rig.short(rig.acts(page)));
    });
  });
});
test('just started, a page that is hidden and asks for no events: OK asks; a page that was in front and is gone: OK asks', function (name) {
  return Promise.all([asking(null), asking(FRONT)]).then(function (ws) {
    return rig.ask(ws[0].tv.appPort, 'POST', '/state?token=' + ws[0].tv.appToken, '{"front":false}').then(function () {
      ws[1].page.kill();
      return wait(3300);
    }).then(function () {
      ws.forEach(function (w) { w.phone.press(6); });
      return wait(500);
    }).then(function () {
      var got = ws.map(function (w) { return w.set.requests.length; }).join();
      ws.forEach(function (w) { w.finish(); });
      check(name, got === '1,1', got);
    });
  });
});
test('just started, a page says front true but asks for no events yet: OK asks nothing', function (name) {
  return asking(null).then(function (w) {
    return rig.ask(w.tv.appPort, 'POST', '/state?token=' + w.tv.appToken, '{"front":true}').then(function (r) {
      w.phone.press(6);
      return wait(400).then(function () {
        w.finish();
        check(name, r.status === 200 && w.set.requests.length === 0, 'told ' + r.status + ', ' + w.set.requests.length + ' request(s)');
      });
    });
  });
});
test('just started, no page yet: TV held asks, and so does the page\'s own button', function (name) {
  return Promise.all([asking(null), asking(null)]).then(function (ws) {
    return Promise.all([holdTv(ws[0].phone), rig.ask(ws[1].tv.appPort, 'POST', '/state?token=' + ws[1].tv.appToken, '{"ask":true}')]).then(function () { return wait(400); }).then(function () {
      var got = ws.map(function (w) { return w.set.requests.length; }).join();
      ws.forEach(function (w) { w.finish(); });
      check(name, got === '1,1', got);
    });
  });
});
test('a program with no page link: the first OK asks, once', function (name) {
  return asking(null, { appToken: '', noApp: true }).then(function (w) {
    [6, 5, 7].forEach(function (c) { w.phone.press(c); });
    return wait(500).then(function () {
      w.finish();
      check(name, w.set.requests.length === 1, w.set.requests.length + ' request(s)');
    });
  });
});
test('outside the app after a refusal: presses ask nothing more', function (name) {
  return asking(HIDDEN).then(function (w) {
    w.phone.press(6);
    return until(w.set.question, 2000).then(function () { w.set.deny(); return wait(300); }).then(function () {
      [6, 5, 7].forEach(function (c) { w.phone.press(c); });
      return wait(500);
    }).then(function () { return w.tv.status(); }).then(function (s) {
      w.finish();
      check(name, w.set.requests.length === 1 && s.remote.tvkeys === 'refused' && w.set.keys.length === 0, w.set.requests.length + ' request(s), ' + s.remote.tvkeys);
    });
  });
});

test('a refusal outlives a restart: the first presses outside the app ask nothing, TV held asks, and after Allow it is forgotten', function (name) {
  return asking(HIDDEN).then(function (w) {
    var set = w.set;
    var said = [];
    function kept() { return JSON.parse(fs.readFileSync(w.tv.file, 'utf8')).tvRefused; }
    function again() { return rig.startService({ keys: 'real', tvPort: set.port, file: w.tv.file, phoneSeed: w.tv.phoneSeed }); }
    function presses(phone) { [6, 5, 7].forEach(function (c) { phone.press(c); }); return wait(500); }
    w.phone.press(6);
    return until(set.question, 2000).then(function () { set.deny(); return wait(300); }).then(function () {
      said.push(kept());
      w.end();
      return again();
    }).then(function (tv) {
      /* The page has told that it is hidden: only the kept refusal stops the presses. */
      var page = rig.openPage(tv.appPort, tv.appToken, HIDDEN);
      return Promise.all([rig.newPhone(tv), until(function () { return page.of('tvkeys').length; }, 2000)]).then(function (got) {
        var phone = got[0];
        return presses(phone).then(function () {
          said.push(set.requests.length);
          return holdTv(phone);
        }).then(function () { return until(set.question, 2000); }).then(function (asked) {
          said.push(asked, set.requests.length);
          if (asked) { set.allow(); }
          return until(function () { return set.keys.length; }, 2000);
        }).then(function () {
          said.push(kept(), w.sent());
          page.kill();
          phone.close();
          tv.stop();
          set.close();
          check(name, same(said, [true, 1, true, 2, undefined, 'KEY_HOME']), JSON.stringify(said));
        });
      });
    });
  });
});

test('outside the app, refused, silent, off or asking: a press asks nothing; idle: once', function (name) {
  return world({ page: HIDDEN, keys: rig.fakeKeys('idle') }).then(function (w) {
    var asks = ['refused', 'silent', 'off', 'asking', 'ready', 'idle'].map(function (phase) {
      return function () {
        w.keys.enter(phase);
        w.keys.asks = 0;
        [6, 5, 7].forEach(function (c) { w.phone.press(c); });
        return wait(120).then(function () { return phase + ' ' + w.keys.asks; });
      };
    });
    var got = [];
    return asks.reduce(function (p, fn) { return p.then(fn).then(function (t) { got.push(t); }); }, Promise.resolve()).then(function () {
      w.end();
      check(name, got.join() === 'refused 0,silent 0,off 0,asking 0,ready 0,idle 1', got.join());
    });
  });
});

/* Each with its own program: an earlier refusal would stop the presses by itself. */
test('outside the app, asked once, then closed or silent: OK, Back and TV ask nothing more, TV held does', function (name) {
  return Promise.all(['off', 'silent'].map(function (phase) {
    return world({ page: HIDDEN, keys: rig.fakeKeys('idle') }).then(function (w) {
      var said = [phase];
      w.phone.press(6);
      return wait(120).then(function () {
        said.push(w.keys.asks);
        w.keys.enter(phase);
        [6, 5, 7].forEach(function (c) { w.phone.press(c); });
        return wait(120);
      }).then(function () { said.push(w.keys.asks); return holdTv(w.phone); }).then(function () {
        said.push(w.keys.asks);
        w.end();
        return said.join(' ');
      });
    });
  })).then(function (got) { check(name, got.join() === 'off 1 1 2,silent 1 1 2', got.join()); });
});

/* ---- why the TV gave no permission ---- */
/* The real keys module with ::1 as the TV's own address: on a Mac the service only takes 127.0.0.1. */
function twoAddresses() {
  return { create: function (o) { o.hosts = ['127.0.0.1', '::1']; return require(require('path').join(rig.root, 'drivers', 'samsung.js')).create(o); } };
}
test('the TV closes 127.0.0.1 at once: the page and the status hear why, the own address is asked, no address and no token told', function (name) {
  var own;
  return asking(FRONT, { keys: twoAddresses() }).then(function (w) {
    var clock = { now: rig.now, setTimeout: setTimeout, clearTimeout: clearTimeout };
    w.set.garbage = function (connection) { connection.socket.destroy(); };
    return new Promise(function (done) { require('./tv-stand-in.js').create({ clock: clock, address: '::1', port: w.set.port }, done); }).then(function (made) {
      own = made;
      own.showAfter = 100;
      own.answerAfter = 100;
      return holdTv(w.phone);
    }).then(function () { return until(own.question, 2000); }).then(function () {
      own.allow();
      return until(function () { return own.keys.length; }, 2000);
    }).then(function () { return w.tv.status(); }).then(function (s) {
      var last = w.page.of('tvkeys').slice(-1)[0] || {};
      var why = last.why || [];
      var text = JSON.stringify(why) + JSON.stringify(s.remote.tvkeysWhy);
      w.finish();
      own.close();
      check(name, last.state === 'ready' && why.length === 2 && why[0].address === 'loop' && why[0].got === 'sent' && why[0].error && why[1].address === 'own' && why[1].got === 'answered' &&
        same(s.remote.tvkeysWhy, why) && !/127\.0|::1/.test(text) && text.indexOf(own.tokens[0]) < 0 && w.tv.raw.indexOf(own.tokens[0]) < 0 && own.keys[0].key === 'KEY_HOME', last.state + ' ' + JSON.stringify(why));
    });
  });
});
test('no address of the TV gives an answer: off after the second round, with the four attempts told', function (name) {
  return asking(HIDDEN, { keys: twoAddresses() }).then(function (w) {
    w.set.garbage = function (connection) { connection.socket.destroy(); };
    w.phone.press(6);
    return until(function () { return (w.page.of('tvkeys').slice(-1)[0] || {}).state === 'off'; }, 6000).then(function () {
      var why = (w.page.of('tvkeys').slice(-1)[0] || {}).why || [];
      w.finish();
      check(name, why.map(function (y) { return y.address + ' ' + y.got; }).join() === 'loop sent,own nothing,loop sent,own nothing' && w.set.requests.length === 2, JSON.stringify(why));
    });
  });
});

/* Five starts from a kept token. */
function fiveStarts(prepare, more) {
  var clock = { now: rig.now, setTimeout: setTimeout, clearTimeout: clearTimeout };
  var file = rig.newFile();
  var seed = require('crypto').randomBytes(32);
  var phoneSeed = require('crypto').randomBytes(32);
  var ready = 0;
  var set;
  rig.lib('state.js').write(file, { id: 'TV-ID', seed: seed }, [{ id: 'PHONE', publicKey: rig.lib('ed25519.js').publicKey(phoneSeed) }], { tvToken: '10000001', speed: 1 });
  function start() { return rig.startService({ keys: more ? twoAddresses() : 'real', tvPort: set.port, file: file, phoneSeed: phoneSeed }); }
  function once(i) {
    if (i === 5) { return null; }
    return start().then(function (tv) {
      var is;
      return until(function () { tv.status().then(function (s) { is = (s.remote || {}).tvkeys; }); return is === 'ready' || is === 'refused'; }, 1200).then(function () {
        if (is === 'ready') { ready += 1; }
        tv.stop();
        return wait(100);
      });
    }).then(function () { return once(i + 1); });
  }
  return new Promise(function (done) { require('./tv-stand-in.js').create({ clock: clock }, done); }).then(function (made) {
    set = made;
    set.showAfter = 100;
    prepare(set);
    return more && more(set);
  }).then(function () {
    return once(0);
  }).then(function () {
    return { set: set, ready: ready, start: start, phoneSeed: phoneSeed, kept: function () { return JSON.parse(fs.readFileSync(file, 'utf8')); } };
  });
}
test('a TV that forgot the token and asks again: five starts put at most one question; the owner holding TV asks', function (name) {
  return fiveStarts(function (set) { set.badToken = 'asks'; }).then(function (r) {
    var questions = r.set.questions;
    var kept = r.kept().tvToken;
    return r.start().then(function (tv) {
      return rig.newPhone(tv).then(function (phone) {
        phone.button(7, true);
        return wait(750).then(function () { phone.button(7, false); return until(function () { return r.set.questions > questions; }, 2000); }).then(function (asked) {
          phone.close();
          tv.stop();
          r.set.close();
          check(name, questions === 1 && r.ready === 0 && kept === '10000001' && asked && r.set.questions === 2, questions + ' question(s) in 5 starts, then ' + r.set.questions + ' after the hold; the token stays in the file: ' + (kept === '10000001'));
        });
      });
    });
  });
});
test('a TV that knows the token: five starts, five times ready, no question', function (name) {
  return fiveStarts(function (set) { set.tokens.push('10000001'); }).then(function (r) {
    r.set.close();
    check(name, r.ready === 5 && r.set.questions === 0 && r.kept().tvToken === '10000001' && r.kept().tvTokenTried === undefined, r.ready + ' ready, ' + r.set.questions + ' question(s)');
  });
});
test('a TV that refuses the token: it is stored as no token, and later starts ask nothing', function (name) {
  return fiveStarts(function () {}).then(function (r) {
    r.set.close();
    check(name, r.set.requests.length === 1 && r.set.questions === 0 && r.kept().tvToken === undefined && r.kept().tvTokenTried === undefined, r.set.requests.length + ' request(s), ' + r.set.questions + ' question(s)');
  });
});

/* The TV closes 127.0.0.1 at once; its own address (::1 here) does what is given. */
function closesFirst(own) {
  return function (set) {
    set.garbage = function (connection) { connection.socket.destroy(); };
    return new Promise(function (done) {
      require('./tv-stand-in.js').create({ clock: { now: rig.now, setTimeout: setTimeout, clearTimeout: clearTimeout }, address: '::1', port: set.port }, done);
    }).then(function (made) { made.showAfter = 100; set.own = made; own(made); });
  };
}
test('a TV that closes 127.0.0.1 and knows the token on its own address: five short starts, five times ready, no question, TV held is home', function (name) {
  return fiveStarts(function () {}, closesFirst(function (own) { own.tokens.push('10000001'); })).then(function (r) {
    var kept = r.kept();
    var own = r.set.own;
    return r.start().then(function (tv) {
      return rig.newPhone(tv).then(function (phone) {
        return wait(500).then(function () { return holdTv(phone); }).then(function () { return wait(200); }).then(function () {
          var keys = own.keys.map(function (k) { return k.key; }).join();
          phone.close();
          tv.stop();
          own.close();
          r.set.close();
          check(name, r.ready === 5 && own.questions + r.set.questions === 0 && kept.tvToken === '10000001' && kept.tvTokenTried === undefined && keys === 'KEY_HOME',
            r.ready + ' ready, ' + (own.questions + r.set.questions) + ' question(s), mark ' + kept.tvTokenTried + ', then ' + keys);
        });
      });
    });
  });
});
test('a TV that closes 127.0.0.1 and forgot the token: five starts, at most one request for each address and one question', function (name) {
  return fiveStarts(function () {}, closesFirst(function (own) { own.badToken = 'asks'; })).then(function (r) {
    var got = [r.set.requests.length, r.set.own.requests.length, r.set.own.questions].join();
    r.set.own.close();
    r.set.close();
    check(name, r.set.requests.length <= 1 && r.set.own.requests.length <= 1 && r.set.own.questions <= 1 && r.kept().tvToken === '10000001', 'requests and questions ' + got);
  });
});

/* ---- how fast ---- */
/* Judged: from the message's bytes at the program's socket to the event written to the page. Printed too,
   not judged: the whole way, with the phone's sealing and the page's reading, which share this process. */
test('from a touch or a press in to the event out: under 20 ms at p95', function (name) {
  var net = require('net');
  var http = require('http');
  var realCreate = net.createServer;
  var realEnd = http.ServerResponse.prototype.end;
  var cameIn = null;
  var inside = [];
  net.createServer = function (fn) {
    return realCreate.call(net, function (socket) {
      socket.on('data', function () { if (cameIn === null) { cameIn = rig.now(); } });
      fn(socket);
    });
  };
  http.ServerResponse.prototype.end = function (body) {
    var done = realEnd.apply(this, arguments);
    if (typeof body === 'string' && /"type":"(lean|press|move)"/.test(body) && cameIn !== null) { inside.push(rig.now() - cameIn); cameIn = null; }
    return done;
  };
  function restore() { net.createServer = realCreate; http.ServerResponse.prototype.end = realEnd; }
  function at(list, share) { return list[Math.max(0, Math.ceil(list.length * share) - 1)].toFixed(1); }
  function send(fn) { cameIn = null; w0.sent = rig.now(); fn(); }
  var w0 = { sent: null };
  return world({ page: FRONT }).then(function (w) {
    var took = { lean: [], press: [], move: [] };
    var all;
    w.page.heard = function (e) { if (w0.sent !== null && took[e.type]) { took[e.type].push(e.at - w0.sent); w0.sent = null; } };
    function one(i) {
      if (i >= 260) { return null; }
      ns += 3e9;
      w0.sent = null;
      if (i % 13 === 0) {
        /* The first step of a swipe. */
        w.phone.touch(100, 500, 1, ns);
        return wait(80).then(function () { send(function () { w.phone.touch(300, 500, 2, ns + 60e6); }); return wait(40); }).then(function () {
          w.phone.touch(300, 500, 4, ns + 300e6);
          return wait(20);
        }).then(function () { return one(i + 1); });
      }
      if (i % 13 === 1) {
        w.phone.button(5, true);
        return wait(20).then(function () { send(function () { w.phone.button(5, false); }); return wait(25); }).then(function () { return one(i + 1); });
      }
      if (i % 13 === 2) { w.phone.touch(500, 500, 1, ns); w.at = ns; }
      send(function () { w.phone.touch(500 + (i % 2 ? 20 : 10), 500, 2, w.at + (i % 13) * 16e6); });
      return wait(25).then(function () { return one(i + 1); });
    }
    return Promise.resolve(one(0)).then(function () {
      w.end();
      restore();
      all = took.lean.concat(took.press, took.move).sort(function (a, b) { return a - b; });
      inside.sort(function (a, b) { return a - b; });
      if (!all.length || !inside.length) { check(name, false, 'nothing came'); return; }
      check(name, inside.length >= 230 && took.move.length >= 15 && took.press.length >= 15 && Number(at(inside, 0.95)) < 20,
        inside.length + ' measured (' + took.lean.length + ' small movements, ' + took.press.length + ' presses, ' + took.move.length + ' first steps): in to out p50 ' +
        at(inside, 0.5) + ' ms, p95 ' + at(inside, 0.95) + ' ms, most ' + at(inside, 1) + ' ms; phone to page p50 ' + at(all, 0.5) + ' ms, p95 whole ' + at(all, 0.95) + ' ms, most ' + at(all, 1) + ' ms');
    });
  }).catch(function (e) { restore(); throw e; });
});

rig.run(tests, 'remote');
