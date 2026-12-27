/* The border between Apple's side and the TV: lib/ names no brand, a driver gets keys and the text of the TV's
   own field, and one that breaks stops nothing. On 127.0.0.1. PAIR_ROOT points at another copy. */
var fs = require('fs');
var path = require('path');
var rig = require('./rig.js');
var check = rig.check;
var wait = rig.wait;

var tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }
function print(more) {
  var said = [];
  var driver = require(path.join(rig.root, 'drivers', 'print.js'));
  return { said: said, create: function (o) {
    o.say = function (l) { said.push(l); };
    Object.keys(more || {}).forEach(function (k) { o[k] = more[k]; });
    return driver.create(o);
  } };
}
function start(driver) {
  return rig.startService({ keys: driver, noApp: true }).then(function (tv) {
    return rig.newPhone(tv).then(function (phone) { return { tv: tv, phone: phone, end: function () { phone.close(); tv.stop(); } }; });
  });
}

test('lib/ and receiver.js name no brand of TV and none of its keys', function (name) {
  var folder = path.join(rig.root, 'lib');
  var files = fs.readdirSync(folder).filter(function (n) { return /\.js$/.test(n); }).map(function (n) { return path.join(folder, n); });
  var found = files.concat(path.join(rig.root, 'receiver.js')).filter(function (f) {
    /* The header of receiver.js tells which file starts it where; atvr4samsung is the name of a source. */
    var text = fs.readFileSync(f, 'utf8').replace(/atvr4samsung/g, '');
    if (/receiver\.js$/.test(f)) { text = text.slice(text.indexOf('*/')); }
    return /samsung|tizen|\bKEY_(?!PLAY_PAUSE|RELEASED)[A-Z]+/i.test(text);
  });
  check(name, files.length === 17 && !found.length, files.length + ' files; ' + found.map(function (f) { return path.basename(f); }).join(', '));
});

test('with no page, the printing driver gets each button as a key', function (name) {
  var driver = print();
  return start(driver).then(function (w) {
    [6, 5, 7, 14, 8, 9, 18].forEach(function (c) { w.phone.press(c); });
    return wait(200).then(function () {
      w.end();
      check(name, driver.said.join() === 'key ok,key back,key home,key playpause,key volup,key voldown,key mute', driver.said.join());
    });
  });
});

test('a TV with a text field of its own: the phone has a keyboard, and what is typed reaches the driver', function (name) {
  var driver = print({ textField: 'yes' });
  return start(driver).then(function (w) {
    return wait(50).then(function () { return w.phone.ask('_tiStart'); }).then(function (a) {
      w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('h') }, 1);
      w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('i') }, 1);
      w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('\n') }, 1);
      return wait(200).then(function () {
        w.end();
        check(name, !!a._c._tiD && driver.said.join() === 'text h,text hi,submit hi', driver.said.join());
      });
    });
  });
});

test('a TV without one: no keyboard, and no text reaches the driver', function (name) {
  var driver = print();
  return start(driver).then(function (w) {
    return w.phone.ask('_tiStart').then(function (a) {
      w.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('h') }, 1);
      return wait(200).then(function () { w.end(); check(name, !a._c._tiD && driver.said.length === 0, driver.said.join()); });
    });
  });
});

test('text typed into the field of the page goes to the page, not to the TV', function (name) {
  var driver = print();
  return rig.startService({ keys: driver }).then(function (tv) {
    var page = rig.openPage(tv.appPort, tv.appToken, { front: true, field: { open: true, text: '' } });
    return Promise.all([rig.newPhone(tv), rig.until(function () { return page.boot; })]).then(function (got) {
      return wait(100).then(function () { return got[0].ask('_tiStart'); }).then(function () {
        got[0].send('_tiC', { _tiV: 1, _tiD: rig.typed('h') }, 1);
        return rig.until(function () { return page.of('text').length; }, 2000);
      }).then(function (came) {
        page.kill();
        got[0].close();
        tv.stop();
        check(name, came && page.of('text')[0].text === 'h' && driver.said.length === 0, 'to the TV: ' + driver.said.join());
      });
    });
  });
});

test('no driver at all: the phone pairs, and presses do nothing', function (name) {
  return start({ create: undefined }).then(function (w) {
    w.phone.press(6);
    return wait(100).then(function () { return w.tv.status(); }).then(function (s) {
      w.end();
      check(name, w.phone.verified && s.remote.tvkeys === 'off', s.remote.tvkeys);
    });
  });
});

rig.run(tests, 'driver');
