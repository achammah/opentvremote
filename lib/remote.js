/* What the iPhone's remote does: touches, buttons, video and caption commands of each phone go to the
   app's page when it is in front, else to the TV as its own keys (docs/page.md, "Who acts"). After TV held, swipes and buttons go to the
   TV until the page says front true again (its home menu may lie over the page). Node 4.4.3.

   create(options) returns:
     attach(send)     one phone's connection; send(name, content) sends it an event. Returns
                        act(message)   true when the message was the remote's
                        answer(name)   what the phone is told for this name, or null; from then on it
                                       also gets the changes of it
                        close()
     text(value), submit(value)   typed on a phone
     code(value)      the pairing code to show, or null
     stop()
   options: link { token, port }, driver (the TV, drivers/README.md), tv { hosts, port, name }, loadToken(), saveToken(token), speed,
   saveSpeed(speed), permitted() (the TV accepts the keys), refused (the TV said no in an
   earlier run), saveRefused(refused), setFieldOpen(open, text), setText(text), fail(where, error), status (an object
   filled here). parts stands in for the modules in checks.
   Nothing here lets an error out: pairing and typing go on without the remote. */
var ALWAYS_TV = ['volup', 'voldown', 'mute'];
/* A TV may take only 15 keys a second: moves that go to it are a little further apart than moves to
   the page, so that none waits there when the front changes. */
var TV_GAP_MS = 70;
/* The page gets 20 moves a second at most, so 50 ms is the least. In the tests on Node 4.4.3, 95 of 100 events
   took 8 ms or less from the phone to the page in one run, 17 on a busier computer: 60 leaves room for most of that.
   No TV has measured it. It is also under 67, the shortest pause of a glide at the
   normal speed (lib/NOTES.md), so it changes no glide there. */
var PAGE_GAP_MS = 60;
var TEXTS_MOST = 32;

function create(options) {
  var opts = options || {};
  var status = opts.status || {};
  var phones = [];
  var touches = 0;            /* fingers put down so far, on any phone */
  var clock;
  var speed = opts.speed || 1;
  var page = { video: null, at: 0, field: { open: false, text: '' } };
  var shown = false;          /* the field as the phones were last told */
  var texts = [];             /* what the page may still send back of what was typed */
  var textNumber = 0;
  var link = null;
  var tv = null;
  var stopped = false;
  var refused = opts.refused === true;   /* the TV's last answer was no */
  var menu = false;           /* TV was held and the TV got its home key: its menu may lie over the page */

  function guard(where, fn, otherwise) {
    try {
      return fn();
    } catch (e) {
      if (opts.fail) { opts.fail(where, e); }
      return otherwise;
    }
  }
  function part(name) {
    return guard(name, function () { return (opts.parts && opts.parts[name]) || require('./' + name + '.js'); }, null);
  }

  var modules = { applink: part('applink'), trackpad: part('trackpad'), nowplaying: part('nowplaying'), tvkeys: opts.driver || null };

  clock = modules.applink ? modules.applink.monotonic : Date.now;

  function front() { return !!link && guard('applink', function () { return link.inFront(); }, false); }
  function toPage(event) { return link ? guard('applink', function () { return link.push(event); }, 0) : 0; }

  /* ---- the TV's own keys ---- */
  function tvState() {
    return tv ? guard('tvkeys', function () { var s = tv.state(); return s && s.state ? s.state : s; }, 'off') : 'off';
  }
  /* True when the key went out to the TV. */
  function tvKey(name) { return !!tv && guard('tvkeys', function () { return tv.key(name) === true; }, false); }
  /* An act of the owner. While a question is open, or the TV already permits, nothing is asked.
     True when it asked: tvkeys then sends the home key of just before, once the TV permits. */
  function ask() {
    var s = tvState();
    return !!tv && s !== 'ready' && s !== 'asking' && guard('tvkeys', function () { return tv.ask() === true; }, false);
  }

  /* Where swipes and buttons go. Under the TV's home menu the page may still say that it is in front:
     from TV held on they go to the TV, until the page says front true again (it says so at a real key too). */
  function appHasThePad() { return front() && !(menu && tvState() === 'ready'); }

  /* Until a page has told this start where it is, a press may have been made in it. Without a page's token there is no page. */
  function outsideForSure() {
    return !link || !(opts.link || {}).token || guard('applink', function () { return link.placed(); }, false);
  }
  /* The first press outside the page asks the TV, when it was never asked: else it would do nothing, without a word.
     After a no only TV held and the page's own button ask, over a restart too. */
  function askAtPress() { if (!refused && tvState() === 'idle' && outsideForSure()) { ask(); } }

  /* ---- presses. toApp: the page was to get this button when it went down. ---- */
  function press(type, name, toApp) {
    if (ALWAYS_TV.indexOf(name) >= 0) { tvKey(name); return; }
    if (name === 'tv' && type === 'hold') {
      var sent = tvKey('home');
      if (ask() || sent) {
        menu = true;
        phones.forEach(function (p) { p.drop(); });
      }
      return;
    }
    if (toApp) { toPage({ type: type, name: name }); return; }
    /* The TV's interface has no long key here: a hold is that key, once. */
    tvKey(name === 'tv' ? 'home' : name);
    if (type === 'press' && (name === 'ok' || name === 'back' || name === 'tv') && !front()) { askAtPress(); }
  }

  /* ---- the video, as the phones may see it: only while the page is in front ---- */
  function video() {
    var v = page.video;
    var out = {};
    if (!v || !front()) { return null; }
    Object.keys(v).forEach(function (k) { out[k] = v[k]; });
    /* The page told the position some time ago; a playing video has gone on since. */
    if (v.playing === true && typeof v.position === 'number') { out.position = v.position + (clock() - page.at) / 1000; }
    return out;
  }
  function showVideo() { phones.forEach(function (p) { p.show(video()); }); }

  /* ---- the text field ---- */
  function showField() {
    var is = page.field.open && front();
    if (is === shown) { return; }
    shown = is;
    guard('field', function () { opts.setFieldOpen(is, is ? page.field.text : ''); });
  }
  function forgetTexts() {
    texts = [];
    textNumber = 0;
    if (link) { guard('applink', function () { link.drop(['text']); }); }
  }
  function field(given) {
    if (!given.open) {
      page.field = { open: false, text: '' };
      forgetTexts();
      showField();
      return;
    }
    if (page.field.open && given.text !== undefined && given.text !== page.field.text) {
      /* The page repeats an older text of the phone while a newer one is on its way to it. */
      if (textNumber > link.collected() && texts.indexOf(given.text) >= 0) { return; }
      forgetTexts();
      page.field.text = given.text;
      if (shown) { guard('text', function () { opts.setText(given.text); }); }
    } else if (!page.field.open) {
      page.field = { open: true, text: given.text || '' };
    }
    showField();
  }
  function text(value) {
    guard('remote', function () {
      if (!link || !shown) { return; }
      if (textNumber <= link.collected()) { texts = [page.field.text]; }
      texts.push(value);
      if (texts.length > TEXTS_MOST) { texts.shift(); }
      page.field.text = value;
      textNumber = toPage({ type: 'text', text: value });
    });
  }

  /* ---- what the page tells ---- */
  function told(fields) {
    if (fields.video !== undefined) {
      page.video = fields.video;
      page.at = clock();
      showVideo();
    }
    if (fields.field) { field(fields.field); }
    if (fields.speed && fields.speed !== speed) {
      speed = fields.speed;
      status.speed = speed;
      toPage({ type: 'settings', speed: speed });
      phones.forEach(function (p) { p.speed(); });
      guard('speed', function () { opts.saveSpeed(speed); });
    }
    if (fields.ask) { ask(); }
  }
  function frontChanged(is) {
    status.front = is;
    phones.forEach(function (p) { p.drop(); });
    showField();
    showVideo();
  }

  /* ---- one phone ---- */
  function attach(send) {
    var closed = false;
    var swipeToApp = false;
    var touch = 0;            /* the number of this phone's touch; its glide keeps it */
    var pressToApp = {};
    var wants = {};
    var pad = modules.trackpad && guard('trackpad', function () {
      return modules.trackpad.create({
        now: clock,
        settings: { speed: speed },
        /* A new touch: where this swipe goes is decided here, for its glide too. */
        began: function () {
          touches += 1;
          touch = touches;
          swipeToApp = appHasThePad();
          pad.settings({ gapMs: swipeToApp ? PAGE_GAP_MS : TV_GAP_MS });
        },
        emit: function (e) {
          guard('remote', function () {
            if (closed) { return; }
            if (e.type === 'move') {
              if (swipeToApp) { toPage({ type: 'move', dir: e.dir, glide: e.glide, touch: touch }); } else { tvKey(e.dir); }
            } else if (e.type === 'lean') {
              if (swipeToApp) { toPage(e); }
            } else {
              press(e.type, e.name, !!pressToApp[e.name]);
            }
          });
        }
      });
    }, null);
    var media = modules.nowplaying && guard('nowplaying', function () {
      return modules.nowplaying.create({ event: function (name, content) { if (!closed && wants[name]) { send(name, content); } } });
    }, null);

    /* The names of the media commands; Play/Pause (_hidC 14) is the trackpad's, so that it acts once.
       The TV has no key for these: when the page does not have the pad they do nothing. */
    function command(message) {
      var c = media ? guard('nowplaying', function () { return media.command(message); }, null) : null;
      if (c && appHasThePad()) { toPage(c); }
    }

    var phone = {
      act: function (message) {
        var name = message._i;
        var content = message._c;
        if (name === '_hidT') {
          if (pad) { guard('trackpad', function () { pad.touch(content); }); }
          return true;
        }
        if (name === '_hidC') {
          if (pad) {
            guard('trackpad', function () {
              var button = content && content._hBtS === 1 && modules.trackpad.BUTTONS[content._hidC];
              if (button) { pressToApp[button] = appHasThePad(); }
              pad.button(content);
            });
          }
          return true;
        }
        if (name === 'MediaControlCommand' || name === 'ToggleCaptions') { command(message); return true; }
        return false;
      },
      answer: function (name) {
        wants[name] = true;
        return media ? guard('nowplaying', function () { return media.answer(name); }, null) : null;
      },
      close: function () {
        if (closed) { return; }
        closed = true;
        phones.splice(phones.indexOf(phone), 1);
        status.phones = phones.length;
        if (pad) { guard('trackpad', function () { pad.stop(); }); }
        if (media) { guard('nowplaying', function () { media.clear(); }); }
      },
      show: function (v) {
        if (media) { guard('nowplaying', function () { if (v) { media.set(v); } else { media.clear(); } }); }
      },
      speed: function () { if (pad) { guard('trackpad', function () { pad.settings({ speed: speed }); }); } },
      drop: function () { if (pad) { guard('trackpad', function () { pad.drop(); }); } }
    };
    phones.push(phone);
    status.phones = phones.length;
    phone.show(video());
    return phone;
  }

  /* ---- start ---- */
  status.front = false;
  status.phones = 0;
  status.speed = speed;
  status.tvkeys = 'off';
  status.link = null;
  if (modules.applink) {
    link = guard('applink', function () {
      var made = modules.applink.create({ token: (opts.link || {}).token, port: (opts.link || {}).port, fail: opts.fail,
        state: function (fields) { guard('remote', function () { told(fields); }); },
        inUse: function () { menu = false; },
        front: function (is) { guard('remote', function () { frontChanged(is); }); } });
      status.link = made.info;
      return made;
    }, null);
  }
  /* How far each address of the TV got, when the driver tells: no address, no token. */
  function tvWhy() {
    return tv ? guard('tvkeys', function () { return tv.state().why || []; }, []) : [];
  }
  Object.defineProperty(status, 'tvkeysWhy', { enumerable: true, configurable: true, get: tvWhy });
  function tvChanged() {
    if (stopped) { return; }
    status.tvkeys = tvState();
    if (status.tvkeys !== 'ready' && status.tvkeys !== 'asking') { menu = false; }
    if (refused ? status.tvkeys === 'ready' : status.tvkeys === 'refused') {
      refused = !refused;
      if (opts.saveRefused) { guard('tvkeys', function () { opts.saveRefused(refused); }); }
    }
    if (status.tvkeys === 'ready' && opts.permitted) { guard('tvkeys', opts.permitted); }
    var why = tvWhy();
    toPage(why.length ? { type: 'tvkeys', state: status.tvkeys, why: why } : { type: 'tvkeys', state: status.tvkeys });
  }
  if (modules.tvkeys) {
    tv = guard('tvkeys', function () {
      return modules.tvkeys.create({ hosts: (opts.tv || {}).hosts, port: (opts.tv || {}).port, name: (opts.tv || {}).name,
        loadToken: opts.loadToken, saveToken: opts.saveToken, changed: tvChanged });
    }, null);
  }
  tvChanged();
  toPage({ type: 'code', code: null });
  toPage({ type: 'settings', speed: speed });
  if (link) { guard('applink', function () { link.start(); }); }

  return {
    attach: function (send) { return guard('remote', function () { return attach(send); }, null); },
    text: text,
    submit: function (value) { if (shown) { toPage({ type: 'submit', text: value }); } },
    code: function (value) { toPage({ type: 'code', code: value }); },
    stop: function () {
      stopped = true;
      phones.slice(0).forEach(function (p) { p.close(); });
      if (link) { guard('applink', function () { link.stop(); }); }
      if (tv) { guard('tvkeys', function () { tv.stop(); }); }
    }
  };
}

module.exports.create = create;
