/* The start file inside a Samsung TV's app (Tizen web service, Node 4.4.3): the TV drives itself.
   docs/tizen.md tells how to pack it. The TV calls onStart, onRequest and onExit. */
var fs = require('fs');
var path = require('path');
var receiver = require('./receiver.js');

function exists(file) {
  try { fs.statSync(file); return true; } catch (e) { return false; }
}

/* Where the pairing is kept: only in the package of an app, which the page's token and config.xml show
   (a TV installs both in <package>/res/wgt). First the package's data folder, then this one. Null anywhere
   else: nothing is written there. */
function ownFolders() {
  var installed = /\/res\/wgt(?=\/|$)/.exec(__dirname);
  if (!exists(path.join(__dirname, 'lib', 'app-token.txt')) || !(installed || exists(path.join(__dirname, 'config.xml')))) { return null; }
  return [installed ? path.join(__dirname.slice(0, installed.index), 'data') : null, __dirname];
}

receiver.setName('Samsung');
receiver.setDriver(require('./drivers/samsung.js'), {});
receiver.setStateFolders(ownFolders());

Object.keys(receiver).forEach(function (k) { module.exports[k] = receiver[k]; });
