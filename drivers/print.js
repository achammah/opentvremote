/* A driver that drives no TV: it prints what a TV would get. For tests, and as an example for authors.
   The interface is in drivers/README.md. */
function create(options) {
  var opts = options || {};
  var say = opts.say || function (line) { console.log(line); };
  var stopped = false;

  /* This "TV" has a text field that is always open, when asked for: the phone then shows its keyboard. */
  if (opts.textField && opts.field) { setTimeout(function () { if (!stopped) { opts.field(true, ''); } }, 0); }

  return {
    key: function (name) {
      if (stopped) { return false; }
      say('key ' + name);
      return true;
    },
    ask: function () { return false; },
    state: function () { return { state: stopped ? 'off' : 'ready' }; },
    text: function (value) { say('text ' + value); },
    submit: function (value) { say('submit ' + value); },
    stop: function () { stopped = true; }
  };
}

module.exports = { create: create };
