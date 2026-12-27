/* The two start files. run.js as a real process with the printing driver, on 127.0.0.1 and free ports; service.js is
   only read, since test-harden.js round starts it in a package. Nothing is announced on a network: run.js gets --iface. */
var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');
var rig = require('./rig.js');
var check = rig.check;
var until = rig.until;

var tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }
var main = path.join(rig.root, 'run.js');
/* No announce, not even on 127.0.0.1: a phone near this computer must not see a false TV. */
var quiet = path.join(__dirname, 'no-announce.js');

function run(args, ports) {
  var env = {};
  Object.keys(process.env).forEach(function (k) { if (!/^REMOTE_/.test(k)) { env[k] = process.env[k]; } });
  if (ports) { env.REMOTE_PORT = String(ports[0]); env.REMOTE_HTTP_PORT = String(ports[1]); env.REMOTE_APP_PORT = String(ports[2]); }
  var child = childProcess.spawn(process.execPath, ['-r', quiet, main].concat(args), { env: env });
  var r = { child: child, out: '', code: null };
  child.stdout.on('data', function (d) { r.out += d; });
  child.stderr.on('data', function (d) { r.out += d; });
  child.on('close', function (code) { r.code = code; });
  return r;
}
function status(port) { return rig.ask(port, 'GET', '/status').then(function (r) { try { return JSON.parse(r.body); } catch (e) { return {}; } }); }

test('run.js says what is wrong and starts nothing', function (name) {
  var all = [['--driver', 'none-such'], ['--driver', 'samsung'], ['--nothing', '1'], ['--name'], ['--state', '/no/such/folder/state.json'], ['--help']].map(function (a) { return run(a); });
  return until(function () { return all.every(function (r) { return r.code !== null; }); }, 20000).then(function () {
    check(name, all.map(function (r) { return r.code; }).join() === '2,2,2,2,2,0' && all.every(function (r) { return /--driver <name>/.test(r.out); }), all.map(function (r) { return r.code + ' ' + r.out.split('\n')[0]; }).join('; '));
  });
});

test('run.js: the code is printed and not in the status, the phone is announced under the name given, the page gets in with its token, Ctrl-C ends it', function (name) {
  var ports;
  var r;
  return Promise.all([rig.freePort(), rig.freePort(), rig.freePort()]).then(function (p) {
    ports = p;
    r = run(['--iface', '127.0.0.1', '--name', 'Test TV', '--page', 'token-of-the-test'], ports);
    return until(function () { return /is announced/.test(r.out); }, 20000);
  }).then(function () { return rig.wait(300); }).then(function () {
    r.phone = rig.connectPhone({ port: ports[0], phoneSeed: require('crypto').randomBytes(32) });
    return r.phone.startPairing();
  }).then(function () {
    return until(function () { return /Type this code on the phone: \d{4}/.test(r.out); });
  }).then(function () { return status(ports[1]); }).then(function (s) {
    r.status = s;
    return Promise.all([rig.ask(ports[2], 'GET', '/events?token=token-of-the-test&boot=&after=0'), rig.ask(ports[2], 'GET', '/events?token=x&boot=&after=0')]);
  }).then(function (got) {
    r.phone.close();
    r.child.kill('SIGINT');
    return until(function () { return r.code !== null; }).then(function () {
      var code = (/phone: (\d{4})/.exec(r.out) || [])[1];
      check(name, r.status.name === 'Test TV' && !!code && !('code' in r.status) && /memory only/.test(r.out) && got[0].status === 200 && got[1].status === 403 && r.code === 0,
        [r.status.name, got[0].status, got[1].status, 'exit ' + r.code].join(', '));
    });
  });
});

test('run.js with a kept pairing: the phone is known again, and the driver gets its keys, its options and the text', function (name) {
  var ports;
  var r;
  var seed = require('crypto').randomBytes(32);
  var file = rig.newFile();
  rig.lib('state.js').write(file, { id: 'TV-ID', seed: require('crypto').randomBytes(32) }, [{ id: 'PHONE', publicKey: rig.lib('ed25519.js').publicKey(seed) }]);
  return Promise.all([rig.freePort(), rig.freePort(), rig.freePort()]).then(function (p) {
    ports = p;
    r = run(['--iface', '127.0.0.1', '--state', file, '--driver-option', 'textField=yes'], ports);
    return until(function () { return /is announced/.test(r.out); }, 20000);
  }).then(function () { return rig.wait(300); }).then(function () { return rig.newPhone({ port: ports[0], phoneSeed: seed }); }).then(function (phone) {
    r.phone = phone;
    phone.press(6);
    return phone.ask('_tiStart');
  }).then(function () {
    r.phone.send('_tiC', { _tiV: 1, _tiD: rig.typed('h') }, 1);
    return until(function () { return /text h/.test(r.out); }, 3000);
  }).then(function (typed) {
    r.phone.close();
    r.child.kill('SIGINT');
    return until(function () { return r.code !== null; }).then(function () { check(name, r.phone.verified && typed && /key ok/.test(r.out) && r.code === 0, 'text ' + typed + ', key ' + /key ok/.test(r.out)); });
  });
});

test('service.js names Samsung and its driver, and writes nothing here', function (name) {
  var service = require(path.join(rig.root, 'service.js'));
  var text = fs.readFileSync(path.join(rig.root, 'service.js'), 'utf8');
  check(name, ['onStart', 'onRequest', 'onExit'].every(function (k) { return typeof service[k] === 'function'; }) && /drivers\/samsung\.js/.test(text) &&
    !fs.existsSync(path.join(rig.root, 'remote-state.json')));
});

rig.run(tests, 'start');
