/* What the phone's Apple TV remote is told about the video playing on the TV, so that it shows
   Play/Pause, skip and subtitles, and what those buttons send back. The fields, flags and the archive
   class (TVRCNowPlayingInfo) are those a real Apple TV sends.

   create({ event: function (name, content) }) returns:
     set(video)   { playing, position, duration, title, subtitlesOn, hasSubtitles }, times in seconds;
                  call it as often as wanted, only changes are sent to event
     clear()      there is no video
     answer(name) the content for 'FetchMediaControlStatus' and 'FetchCurrentNowPlayingInfoEvent', and
                  for the events owed to a phone that subscribes: 'MediaControlStatus', '_iMC',
                  'NowPlayingInfo'. null for any other name. Sends nothing itself.
     command(message)  { type: 'playpause' } | { type: 'skip', seconds } | { type: 'subtitles', on }
                  | null
   The title goes to the phone and nowhere else: nothing here logs. */

var bplist = require('./bplist.js');

var PLAYING = 1805;
var PAUSED = 1806;
var NO_VIDEO = 256;
var STATE_PLAYING = 1;
var STATE_PAUSED = 2;
var STATE_STOPPED = 3;
var SKIP_COMMAND = 7;
var KEY_PLAY_PAUSE = 14;
var KEY_RELEASED = 2;
/* Seconds from 1 Jan 1970 to 1 Jan 2001, where Apple's timestamps start. */
var APPLE_EPOCH = 978307200;
/* Full updates at least this far apart: at most 2 in any second. */
var FULL_GAP_MS = 500;
/* How far the app's position may stray from where the phone thinks it is, in seconds. */
var DRIFT_PLAYING = 2;
var DRIFT_PAUSED = 0.5;
var MAX_TITLE = 200;
var MAX_SECONDS = 1e9;
var MAX_SKIP = 3600;

/* At most MAX_TITLE UTF-16 units, and never half of a surrogate pair. */
function cleanTitle(title) {
  var out = '';
  var i;
  var c;
  var next;
  if (typeof title !== 'string') { return out; }
  for (i = 0; i < title.length && out.length < MAX_TITLE; i += 1) {
    c = title.charCodeAt(i);
    next = i + 1 < title.length ? title.charCodeAt(i + 1) : 0;
    if (c >= 0xd800 && c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      if (out.length + 2 > MAX_TITLE) { break; }
      out += title.charAt(i) + title.charAt(i + 1);
      i += 1;
    } else {
      out += c >= 0xd800 && c <= 0xdfff ? '\ufffd' : title.charAt(i);
    }
  }
  return out;
}

function seconds(v) { return typeof v === 'number' && v > 0 && v <= MAX_SECONDS ? v : 0; }

/* The NSKeyedArchiver form, as Apple's own archiver writes it: every value is its own object, named
   by reference; object 0 stands for nil. A key left out of the values is nil to the reader. */
function archive(values, metadata) {
  var objects = ['$null'];
  function ref(v) { objects.push(v); return new bplist.Uid(objects.length - 1); }
  function classRef(name) { return ref({ $classname: name, $classes: [name, 'NSObject'] }); }
  var root = {};
  var top = ref(root);
  var meta;
  Object.keys(values).forEach(function (k) { root[k] = ref(values[k]); });
  if (metadata) {
    meta = {};
    root.metadata = ref(meta);
    meta.title = ref(metadata.title);
    meta.duration = ref(metadata.duration);
    meta.timeOffset = ref(metadata.timeOffset);
    meta.timestamp = ref(metadata.timestamp);
    /* These two Apple writes as plain values, not references. */
    meta.kind = 0;
    meta.isAppleOriginal = false;
    meta.$class = classRef('TVRCNowPlayingMetadata');
  }
  root.$class = classRef('TVRCNowPlayingInfo');
  return bplist.write({ $version: 100000, $archiver: 'NSKeyedArchiver', $top: { root: top }, $objects: objects });
}

function fullArchive(v) {
  return archive({ playbackState: v.playing ? STATE_PLAYING : STATE_PAUSED, playbackRate: v.playing ? 1 : 0,
    captionsEnabled: v.captions, hasValidCaptionOptions: v.hasSubtitles },
    { title: v.title, duration: v.duration, timeOffset: v.position, timestamp: v.at / 1000 - APPLE_EPOCH });
}

function stoppedArchive() {
  return archive({ playbackState: STATE_STOPPED, playbackRate: 0, captionsEnabled: false, hasValidCaptionOptions: false });
}

function create(options) {
  var event = options.event;
  /* The clock and timers are replaced only by the tests. */
  var now = options.now || Date.now;
  var later = options.setTimeout || setTimeout;
  var cancel = options.clearTimeout || clearTimeout;
  var video = null; // the latest from the app
  var sent = null; // what the phone was last told
  var lastFull = null;
  var held = null;

  function flags() { return !video ? NO_VIDEO : (video.playing ? PLAYING : PAUSED); }

  function sendFlags() {
    event('_iMC', { _mcF: flags() });
    event('MediaControlStatus', { MediaControlFlags: flags() });
  }

  function sendInfo(data) { event('NowPlayingInfo', { NowPlayingInfoKey: data }); }

  /* Whether the phone's copy is wrong in a way only a full update mends. */
  function needsFull() {
    var expected;
    if (!sent) { return true; }
    if (sent.playing !== video.playing || sent.title !== video.title || sent.duration !== video.duration) { return true; }
    expected = sent.position + (sent.playing ? (video.at - sent.at) / 1000 : 0);
    if (sent.duration && expected > sent.duration) { expected = sent.duration; }
    return Math.abs(video.position - expected) > (video.playing ? DRIFT_PLAYING : DRIFT_PAUSED);
  }

  function update() {
    var t = now();
    var captions;
    if (!video) { return; }
    captions = sent && (sent.captions !== video.captions || sent.hasSubtitles !== video.hasSubtitles);
    if (needsFull()) {
      if (lastFull === null || t - lastFull >= FULL_GAP_MS || t < lastFull) {
        lastFull = t;
        sent = video;
        sendInfo(fullArchive(video));
        return;
      }
      if (held === null) {
        held = later(function () { held = null; update(); }, FULL_GAP_MS - (t - lastFull));
      }
    }
    if (captions) {
      sent.captions = video.captions;
      sent.hasSubtitles = video.hasSubtitles;
      sendInfo(archive({ captionsEnabled: video.captions, hasValidCaptionOptions: video.hasSubtitles }));
    }
  }

  function set(input) {
    var before = flags();
    var duration;
    var position;
    if (!input || typeof input !== 'object') { return; }
    duration = seconds(input.duration);
    position = seconds(input.position);
    video = {
      playing: input.playing === true,
      duration: duration,
      position: duration && position > duration ? duration : position,
      title: cleanTitle(input.title),
      hasSubtitles: input.hasSubtitles === true,
      captions: input.hasSubtitles === true && input.subtitlesOn === true,
      at: now()
    };
    if (flags() !== before) { sendFlags(); }
    update();
  }

  function clear() {
    if (!video) { return; }
    if (held !== null) { cancel(held); held = null; }
    video = null;
    sent = null;
    sendFlags();
    sendInfo(stoppedArchive());
  }

  function answer(name) {
    if (name === 'FetchMediaControlStatus' || name === 'MediaControlStatus') { return { MediaControlFlags: flags() }; }
    if (name === '_iMC') { return { _mcF: flags() }; }
    /* The position is the one last reported, stamped with its own time: the phone counts on from it. */
    if (name === 'NowPlayingInfo') { return { NowPlayingInfoKey: video ? fullArchive(video) : stoppedArchive() }; }
    /* The Apple TV answers this request empty and sends the event NowPlayingInfo after it. */
    if (name === 'FetchCurrentNowPlayingInfoEvent') { return {}; }
    return null;
  }

  function command(message) {
    var content;
    var skip;
    if (!message || typeof message !== 'object') { return null; }
    content = message._c;
    if (!content || typeof content !== 'object') { return null; }
    if (message._i === '_hidC') {
      /* A press sends two messages; the release counts. */
      return content._hidC === KEY_PLAY_PAUSE && content._hBtS === KEY_RELEASED ? { type: 'playpause' } : null;
    }
    if (message._i === 'MediaControlCommand') {
      skip = content.MessageKeySkipSeconds;
      if (content.MediaControlCommand !== SKIP_COMMAND || typeof skip !== 'number' || !(skip !== 0 && Math.abs(skip) <= MAX_SKIP)) { return null; }
      return { type: 'skip', seconds: skip };
    }
    if (message._i === 'ToggleCaptions') {
      /* The phone's framework sends the text YES or NO (TVRemoteCore, _toggleCaptions:completion:). */
      if (content.CaptionsEnabled === 'YES') { return { type: 'subtitles', on: true }; }
      if (content.CaptionsEnabled === 'NO') { return { type: 'subtitles', on: false }; }
    }
    return null;
  }

  return { set: set, clear: clear, answer: answer, command: command };
}

module.exports.create = create;
