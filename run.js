/* The start file on a computer at home that is always on: it drives a TV over the network.
     node run.js --driver samsung --host <the TV's address> --name "Living room" --state <file>
   Without --state the pairing is forgotten when it stops. node run.js --help lists the options. */
var fs = require('fs');
var path = require('path');
var receiver = require('./receiver.js');

var HELP = [
  'node run.js [options]',
  '  --driver <name>    samsung, print, or the path of your own (default: print)',
  '  --host <address>   the TV; give it once for each address',
  '  --name <text>      the name the phone shows (default: My TV)',
  '  --state <file>     keeps the pairing in this file; its folder must exist',
  '  --iface <address>  use only this address of the computer',
  '  --page <token>     allow a page on this computer to take part (docs/page.md); the token is yours to choose',
  '  --driver-option <name=value>'
].join('\n');

function read(args) {
  var out = { driver: 'print', hosts: [], name: 'My TV', options: {} };
  var i;
  var value;
  for (i = 0; i < args.length; i += 2) {
    value = args[i + 1];
    if (args[i] === '--help') { return null; }
    if (value === undefined) { throw new Error('no value for ' + args[i]); }
    if (args[i] === '--driver') { out.driver = value; }
    else if (args[i] === '--host') { out.hosts.push(value); }
    else if (args[i] === '--name') { out.name = value; }
    else if (args[i] === '--state') { out.state = path.resolve(value); }
    else if (args[i] === '--iface') { out.iface = value; }
    else if (args[i] === '--page') { out.page = value; }
    else if (args[i] === '--driver-option' && value.indexOf('=') > 0) { out.options[value.slice(0, value.indexOf('='))] = value.slice(value.indexOf('=') + 1); }
    else { throw new Error('unknown option ' + args[i]); }
  }
  return out;
}

function driverFile(name) {
  return /^[a-z0-9-]+$/.test(name) ? path.join(__dirname, 'drivers', name + '.js') : path.resolve(name);
}

var given;
try {
  given = read(process.argv.slice(2));
  if (given && given.driver === 'samsung' && !given.hosts.length) { throw new Error('the samsung driver needs --host'); }
  if (given && !fs.existsSync(driverFile(given.driver))) { throw new Error('no driver ' + given.driver); }
  if (given && given.state && !fs.existsSync(path.dirname(given.state))) { throw new Error('no folder ' + path.dirname(given.state)); }
} catch (e) {
  console.log(e.message + '\n\n' + HELP);
  process.exit(2);
}
if (!given) { console.log(HELP); process.exit(0); }

if (given.iface) { process.env.REMOTE_IFACE = given.iface; }
if (given.page) { process.env.REMOTE_APP_TOKEN = given.page; }
if (given.hosts.length) { given.options.hosts = given.hosts; }
receiver.onComputer();
receiver.setName(given.name);
receiver.setDriver(require(driverFile(given.driver)), given.options);
if (given.state) { receiver.setStateFile(given.state); }
receiver.setHandlers({ onCode: function (code) { if (code) { console.log('Type this code on the phone: ' + code); } } });
receiver.onStart();
console.log('"' + given.name + '" is announced. Open the Apple TV remote on the iPhone and choose it. Ctrl-C stops.');
if (!given.state) { console.log('The pairing is kept in memory only; --state <file> keeps it.'); }

process.on('SIGINT', function () { receiver.onExit(function () { process.exit(0); }); });
