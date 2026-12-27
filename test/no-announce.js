/* Loaded with node -r by test-start.js: the announce leaves no packet. */
require('dgram').createSocket = function () {
  return { on: function () {}, addMembership: function () {}, setMulticastInterface: function () {}, setMulticastTTL: function () {},
    bind: function (port, a, b) { (typeof a === 'function' ? a : b)(); },
    send: function (buf, from, len, port, address, done) { if (done) { done(null); } }, close: function () {} };
};
