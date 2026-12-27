/* The mDNS announce. The records are those atvr4samsung publishes (companion/discovery.py companion_txt_records, advertise_companion). */
var dgram = require('dgram');
var crypto = require('crypto');

var MDNS_PORT = 5353;
var GROUP = '224.0.0.251';
var SERVICE = '_companion-link._tcp.local';
var ENUM = '_services._dns-sd._udp.local';
var TTL = 4500;
/* The pointer records put the name in a phone's list: without a goodbye it stays this long at most. */
var POINTER_TTL = 120;
/* How long stopping waits for the goodbye to leave. */
var GOODBYE_MS = 300;

/* discovery.py _identity_bytes: first 6 bytes of SHA-256 over a fixed label, field and identifier */
function identityBytes(identifier, field) {
  var material = 'atvr4samsung-companion-txt-v1\u0000' + field + '\u0000' + identifier;
  return new Buffer(crypto.createHash('sha256').update(material, 'utf8').digest('hex'), 'hex').slice(0, 6);
}

/* discovery.py lines 58-70 */
function txtRecords(identifier) {
  var ba = identityBytes(identifier, 'rpBA');
  var parts = [];
  var i;
  ba[0] = (ba[0] | 2) & 0xfe;
  for (i = 0; i < 6; i += 1) { parts.push(('0' + ba[i].toString(16)).slice(-2).toUpperCase()); }
  return [
    'rpMac=1',
    'rpHA=' + identityBytes(identifier, 'rpHA').toString('hex'),
    'rpHN=' + identityBytes(identifier, 'rpHN').toString('hex'),
    'rpVr=715.2',
    'rpMd=AppleTV14,1',
    'rpFl=0x36782',
    'rpAD=' + identityBytes(identifier, 'rpAD').toString('hex'),
    'rpHI=' + identityBytes(identifier, 'rpHI').toString('hex'),
    'rpBA=' + parts.join(':'),
    'rpMRtID=' + identifier
  ];
}

function u16(n) {
  var b = new Buffer(2);
  b.writeUInt16BE(n, 0);
  return b;
}

function u32(n) {
  var b = new Buffer(4);
  b.writeUInt32BE(n, 0);
  return b;
}

function label(s) {
  var body = new Buffer(s, 'utf8');
  return Buffer.concat([new Buffer([body.length]), body]);
}

function dnsName(name) {
  var parts = name.split('.').map(label);
  parts.push(new Buffer([0]));
  return Buffer.concat(parts);
}

/* cls 1 is a shared record, 0x8001 sets the mDNS cache-flush bit on a unique one. */
function record(name, type, cls, ttl, data) {
  return Buffer.concat([dnsName(name), u16(type), u16(cls), u32(ttl), u16(data.length), data]);
}

/* info: name, port, identifier, addresses. ttl 0 says goodbye. */
function announcePacket(info, ttl, id) {
  var instance = info.name + '.' + SERVICE;
  /* zeroconf gives the service its own name as host name (ServiceInfo.set_server_if_missing). */
  var host = instance;
  var records = [
    record(ENUM, 12, 1, Math.min(ttl, POINTER_TTL), dnsName(SERVICE)),
    record(SERVICE, 12, 1, Math.min(ttl, POINTER_TTL), dnsName(instance)),
    record(instance, 33, 0x8001, ttl, Buffer.concat([u16(0), u16(0), u16(info.port), dnsName(host)])),
    record(instance, 16, 0x8001, ttl, Buffer.concat(txtRecords(info.identifier).map(label)))
  ];
  info.addresses.forEach(function (ip) {
    records.push(record(host, 1, 0x8001, ttl, new Buffer(ip.split('.').map(Number))));
  });
  var header = Buffer.concat([u16(id || 0), u16(0x8400), u16(0), u16(records.length), u16(0), u16(0)]);
  return Buffer.concat([header].concat(records));
}

function readName(buf, offset) {
  var parts = [];
  var next = -1;
  var jumps = 0;
  var len;
  while (true) {
    if (offset >= buf.length) { throw new Error('name runs past the packet'); }
    len = buf[offset];
    if (len === 0) { offset += 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (next < 0) { next = offset + 2; }
      offset = ((len & 0x3f) << 8) | buf[offset + 1];
      jumps += 1;
      if (jumps > 20) { throw new Error('pointer loop'); }
    } else {
      parts.push(buf.toString('utf8', offset + 1, offset + 1 + len));
      offset += 1 + len;
    }
  }
  return { name: parts.join('.'), end: next < 0 ? offset : next };
}

/* True when the packet asks for our service, our instance or the service list. */
function asksForUs(buf, name) {
  if (buf.length < 12 || (buf[2] & 0x80)) { return false; }
  var count = buf.readUInt16BE(4);
  var offset = 12;
  var instance = (name + '.' + SERVICE).toLowerCase();
  var i;
  var q;
  var asked;
  for (i = 0; i < count; i += 1) {
    q = readName(buf, offset);
    asked = q.name.toLowerCase();
    if (asked === SERVICE || asked === ENUM || asked === instance) { return true; }
    offset = q.end + 4;
  }
  return false;
}

/* options: name, port, identifier, loopback (address or null), addresses(), state.
   With loopback set, the socket is bound to it and every packet is sent to it, never to the group. */
function start(options) {
  var state = options.state;
  var lo = options.loopback;
  var socket = null;
  var timer = null;
  var stopped = false;
  state.packetsSent = 0;
  state.queriesReceived = 0;
  state.errors = 0;
  state.steps = {};

  function fail(where, e) {
    state.errors += 1;
    state.lastError = where + ': ' + String((e && (e.code || e.message)) || e);
  }

  function send(port, address, ttl, id, then) {
    try {
      var ips = options.addresses();
      state.announcedAddresses = ips;
      var packet = announcePacket({ name: options.name, port: options.port, identifier: options.identifier,
        addresses: ips }, ttl, id);
      socket.send(packet, 0, packet.length, port, address, function (e) {
        if (e) { fail('send', e); } else { state.packetsSent += 1; }
        if (then) { then(); }
      });
    } catch (e) {
      fail('send', e);
      if (then) { then(); }
    }
  }

  function announce() { send(MDNS_PORT, lo || GROUP, TTL, 0); }

  function step(name, fn) {
    try {
      fn();
      state.steps[name] = 'ok';
    } catch (e) {
      state.steps[name] = 'error: ' + String(e.message || e);
    }
  }

  try {
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', function (e) { fail('socket', e); });
    socket.on('message', function (msg, from) {
      try {
        if (stopped || !asksForUs(msg, options.name)) { return; }
        state.queriesReceived += 1;
        /* A plain DNS resolver asks from another port and needs the answer on it. */
        if (from.port !== MDNS_PORT) { send(from.port, from.address, 10, msg.readUInt16BE(0)); } else { announce(); }
      } catch (e) {
        fail('query', e);
      }
    });
    var bound = function () {
      state.steps.bind = 'ok';
      step('addMembership', function () {
        if (lo) { socket.addMembership(GROUP, lo); } else { socket.addMembership(GROUP); }
      });
      if (lo) { step('setMulticastInterface', function () { socket.setMulticastInterface(lo); }); }
      step('setMulticastTTL', function () { socket.setMulticastTTL(255); });
      announce();
      timer = setInterval(announce, 3000);
    };
    if (lo) { socket.bind(MDNS_PORT, lo, bound); } else { socket.bind(MDNS_PORT, bound); }
  } catch (e) {
    fail('start', e);
  }

  return {
    /* Says goodbye: the records once more with a time to live of 0, in two packets, then closes.
       done() is called then, after 300 ms at the latest. */
    stop: function (done) {
      var left = 2;
      var closed = false;
      var wait;
      function finish() {
        if (closed) { return; }
        closed = true;
        clearTimeout(wait);
        try { socket.close(); } catch (e) { fail('close', e); }
        if (done) { done(); }
      }
      function sent() {
        left -= 1;
        if (!left) { finish(); }
      }
      if (stopped) { return; }
      stopped = true;
      clearInterval(timer);
      wait = setTimeout(finish, GOODBYE_MS);
      send(MDNS_PORT, lo || GROUP, 0, 0, sent);
      send(MDNS_PORT, lo || GROUP, 0, 0, sent);
    }
  };
}

module.exports.start = start;
module.exports.txtRecords = txtRecords;
module.exports.asksForUs = asksForUs;
