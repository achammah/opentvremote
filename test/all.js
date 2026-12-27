/* Runs every test, one after the other: node test/all.js. Exit 0 only when each one passed. */
var path = require('path');
var childProcess = require('child_process');

var TESTS = [['test-ciphers.js'], ['test-parsers.js'], ['test-input.js'], ['test-trackpad.js'], ['test-nowplaying.js'], ['test-harden.js'], ['test-harden.js', 'keep'],
  ['test-harden.js', 'round'], ['test-applink.js'], ['test-samsung.js'], ['test-drivers.js'], ['test-start.js'], ['test-remote.js']];
var failed = 0;

console.log('Node ' + process.version);
TESTS.forEach(function (t) {
  var started = Date.now();
  var run = childProcess.spawnSync(process.execPath, [path.join(__dirname, t[0])].concat(t.slice(1)), { encoding: 'utf8', maxBuffer: 1e8 });
  var lines = String(run.stdout).trim().split('\n');
  var ok = run.status === 0;
  if (!ok) { failed += 1; }
  console.log((ok ? 'ok    ' : 'FAIL  ') + t.join(' ') + ': ' + lines[lines.length - 1] + ' (' + Math.round((Date.now() - started) / 1000) + ' s)');
  lines.forEach(function (l) { if (/^FAIL/.test(l)) { console.log('      ' + l); } });
  if (!ok) { console.log(String(run.stderr).slice(-2000)); }
});
console.log(failed ? failed + ' of ' + TESTS.length + ' failed' : 'all ' + TESTS.length + ' passed');
process.exit(failed ? 1 : 0);
