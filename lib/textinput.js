/* The receiving side of the phone's keyboard session.
   - Phone to TV: _tiStart, _tiC (text operations in a binary plist archive), _tiStop. Operations
     follow atvr4samsung companion/server.py handle__tistart and handle__tic (textToAssert, then
     deletionCount, then insertionText; at most 1024 characters).
   - TV to phone: the phone learns that a field is open from the _tiD archive, in the answer to
     _tiStart or in a _tiStarted event, and that it closed from _tiStopped; the archive layout is
     atvr4samsung companion/protocol/appletv.py rti_encoded_data and rti_focus_state.
   - One text, shared: the TV's setText and another phone's edit reach an open session as
     _tiStopped then _tiStarted, the pair of events the reference uses when a field closes and
     opens (it has no event for a text that changes). The cursor is at the end: the archive gives
     the text as what stands before it.
   - The phone's own selection or cursor comes with textToAssert, as selectionRangeToAssert (an
     archived range, in UTF-16 units). It is kept for that phone while the text stays as it is: what
     is typed replaces the selection or goes in at the cursor, a delete removes the selection.
   - An iPhone was seen to send two _tiC per key press: the
     press (it carries inputSourceState; insertionText or a deletion count), then one without it
     whose size follows the length of the text: the text so far. The press is applied once, and
     the second one replaces the text. Assumed: it holds the WHOLE text. Where it could as well be
     only the current word (no space in it, the text has one, the lengths differ), the text the
     presses made is kept, so that either reading leaves a correct text for typing at the end.
   - A change counts only inside a session the connection opened with _tiStart.
   - Return: taken to arrive as inserted text holding a newline, which is not kept and raises
     onSubmit. No reference says what an iPhone sends; a trace of the real one will tell. */
var crypto = require('crypto');
var bplist = require('./bplist.js');

var MAX_TEXT = 1024;
/* Characters as the reference counts them: a surrogate pair is one. */
function characters(s) { return s.match(/[\ud800-\udbff][\udc00-\udfff]|[\s\S]/g) || []; }

/* What the phone is told about an open field, in the shape a real Apple TV uses: a keyed archive with the field's
   traits, a 16-byte session id and the document state, whose contextBeforeInput is the text before
   the cursor. An empty field has no contextBeforeInput. */
function fieldArchive(text, session) {
  var objects = ['$null'];
  function add(v) {
    objects.push(v);
    return new bplist.Uid(objects.length - 1);
  }
  function kind(name) { return add({ $classname: name, $classes: [name, 'NSObject'] }); }
  function dictionary(pairs) {
    var keys = [];
    var values = [];
    Object.keys(pairs).forEach(function (k) {
      keys.push(add(k));
      values.push(add(pairs[k]));
    });
    return { 'NS.keys': keys, 'NS.objects': values, $class: kind('NSDictionary') };
  }
  var field = { $class: kind('TIDocumentState') };
  if (text !== '') { field.contextBeforeInput = add(text); }
  var state = { docSt: add(field), originatedFromSource: false, updateMask: 0, $class: kind('RTIDocumentState') };
  var userInfo = dictionary({
    UseAutomaticEndpointing: false, SuppressAssistantBar: false, RTIInputDelegateClassName: 'UISearchBarTextField',
    HasPreviousKeyResponder: 0, HasNextKeyResponder: 0, ReturnKeyEnabled: true, ShouldDisplayGenmojiIfEnabled: 1,
    InputViewHiddenCount: 0, ForceEnableDictation: false, ShouldSuppressSoftwareKeyboardForKeyboardCamera: false,
    ForceDisableDictation: false, SuppressSoftwareKeyboard: false, AcceptsDictationResults: false,
    ShouldDisplayWritingToolsCandidateOptions: 0, HasCustomInputViewController: false,
    ShouldDisplayLongFormSmartReplyCandidateOptions: 1, ForceFloatingKeyboard: false,
    CorrectionLearningAllowed: true, ShouldSuppressSoftwareKeyboard: false,
    ShouldUseDictationSearchFieldBehavior: 0
  });
  userInfo['NS.keys'].push(add('DisableBecomeFirstResponder'));
  userInfo['NS.objects'].push(add(dictionary({ disabled: 0 })));
  var traits = {
    title: add('Search'), prompt: add('Search'), cfmType: 87, traitsMask: 576, userInfo: add(userInfo),
    tiTraits: add({ flags: 1417695878, auxFlags: 1, version: 2, $class: kind('TITextInputTraits') }),
    $class: kind('RTIDocumentTraits')
  };
  return bplist.write({
    $version: 100000,
    $archiver: 'RTIKeyedArchiver',
    $top: { documentTraits: add(traits), sessionUUID: add(session), documentState: add(state) },
    $objects: objects
  });
}

function cut(s) {
  var units = characters(s);
  return units.length > MAX_TEXT ? units.slice(0, MAX_TEXT).join('') : s;
}

/* True when the place cuts a surrogate pair in two. */
function splits(s, at) { return /[\ud800-\udbff]/.test(s.charAt(at - 1)) && /[\udc00-\udfff]/.test(s.charAt(at)); }

/* Text from the wire: a lone half of a surrogate pair is dropped. */
function whole(s) {
  return characters(s).filter(function (c) { return c.length === 2 || !/[\ud800-\udfff]/.test(c); }).join('');
}

/* What a keyboard message carries, for the trace: the names of its values, the deletion count and
   the number of characters inserted. Never the text. */
function describe(data) {
  var archive = bplist.parse(data);
  var names = [];
  [['textOperations'], ['textOperations', 'keyboardOutput']].forEach(function (path) {
    var o = bplist.archiveProperty(archive, path);
    if (o && typeof o === 'object') {
      Object.keys(o).forEach(function (k) { if (k !== '$class') { names.push(k.slice(0, 40)); } });
    }
  });
  var out = { fields: names.slice(0, 20) };
  var insert = bplist.archiveProperty(archive, ['textOperations', 'keyboardOutput', 'insertionText']);
  var deletion = bplist.archiveProperty(archive, ['textOperations', 'keyboardOutput', 'deletionCount']);
  if (typeof insert === 'string') { out.inserted = characters(insert).length; }
  if ((typeof deletion === 'number' || typeof deletion === 'string') && !isNaN(Number(deletion))) {
    out.deletionCount = Number(deletion);
  }
  return out;
}

/* One text field for the whole TV. options: onText(text), onSubmit(text), changed(open, text).
   A client is a connection: it has textSession (true after its _tiStart) and event(name, content). */
function create(options) {
  var open = false;
  var text = '';
  var clients = [];
  /* One id for each opening of the field. */
  var session = crypto.randomBytes(16);

  function content() { return open ? { _tiV: 1, _tiD: fieldArchive(text, session) } : {}; }

  function remove(client) {
    client.textSession = false;
    var at = clients.indexOf(client);
    if (at >= 0) { clients.splice(at, 1); }
  }

  /* Every open session but the one given gets the text the TV holds now. */
  function push(except) {
    clients.slice(0).forEach(function (client) {
      if (client === except) { return; }
      client.event('_tiStopped', {});
      client.event('_tiStarted', content());
    });
  }

  /* The range the message gives, when it lies in the text it speaks of; else null. */
  function range(get, within) {
    var at = get(['selectionRangeToAssert', 'NS.rangeval.location']);
    var length = get(['selectionRangeToAssert', 'NS.rangeval.length']);
    if (typeof at !== 'number' || typeof length !== 'number' || at < 0 || length < 0 || Math.floor(at) !== at ||
        Math.floor(length) !== length || at + length > within.length || splits(within, at) || splits(within, at + length)) {
      return null;
    }
    return { at: at, length: length };
  }

  function operations(data, client) {
    var archive = bplist.parse(data);
    var get = function (path) { return bplist.archiveProperty(archive, ['textOperations'].concat(path)); };
    var assert = get(['textToAssert']);
    var insert = get(['keyboardOutput', 'insertionText']);
    var deletion = get(['keyboardOutput', 'deletionCount']);
    var added = typeof insert === 'string' ? whole(insert) : null;
    var submit = false;
    var next;
    var units;
    /* The second message of a real iPhone's key press: the text so far. */
    if (get(['inputSourceState']) === null && get(['isAutoFillTextOperation']) !== null) {
      if (added === null) { return { text: text, submit: false }; }
      next = added.replace(/[\r\n]+/g, '');
      var couldBeWord = /\s/.test(text) && !/\s/.test(next) && characters(next).length !== characters(text).length;
      return { text: couldBeWord ? text : cut(next), submit: false };
    }
    next = typeof assert === 'string' ? whole(assert) : text;
    var kept = client.selection && client.selection.of === text ? client.selection : null;
    var selection = typeof assert === 'string' ? range(get, next) : range(get, next) || kept;
    if (deletion || added !== null) {
      var from = selection ? selection.at : next.length;
      var selected = selection ? selection.length : 0;
      var before = next.slice(0, from);
      var after = next.slice(from + selected);
      /* A delete with something selected removes that, and nothing before it. */
      if (deletion && !selected) {
        units = characters(before);
        before = units.slice(0, Math.max(0, units.length - Math.max(0, Number(deletion) || 0))).join('');
      }
      if (added !== null) {
        submit = /[\r\n]/.test(added);
        before += added.replace(/[\r\n]+/g, '');
      }
      next = before + after;
      selection = after ? { at: before.length, length: 0 } : null;
    }
    next = cut(next);
    client.selection = selection && selection.at + selection.length <= next.length ?
      { at: selection.at, length: selection.length, of: next } : null;
    return { text: next, submit: submit };
  }

  return {
    /* Returns the content to answer a request with, or null when the message needs no answer. */
    message: function (client, m) {
      if (m._i === '_tiStart' && m._t === 2) {
        remove(client);
        client.textSession = true;
        client.selection = null;
        clients.push(client);
        return content();
      }
      if (m._i === '_tiStop' && m._t === 2) {
        remove(client);
        return {};
      }
      if (m._i === '_tiC' && m._t === 1 && open && client.textSession) {
        var done = operations(m._c && m._c._tiD, client);
        if (done.text !== text) {
          text = done.text;
          options.changed(open, text);
          options.onText(text);
          push(client);
        }
        if (done.submit) { options.onSubmit(text); }
      }
      return null;
    },
    /* Called when the TV's field opens or closes. */
    setFieldOpen: function (isOpen, currentText) {
      var next = isOpen ? cut(String(currentText || '')) : '';
      var moved = !!isOpen !== open || next !== text;
      if (isOpen && !open) { session = crypto.randomBytes(16); }
      open = !!isOpen;
      text = next;
      options.changed(open, text);
      if (!moved) { return; }
      clients.slice(0).forEach(function (client) {
        client.event(open ? '_tiStarted' : '_tiStopped', content());
      });
    },
    /* The TV side changed the text of its open field. With no field open there is no text. */
    setText: function (value) {
      var next = cut(String(value === undefined || value === null ? '' : value));
      if (!open || next === text) { return; }
      text = next;
      options.changed(open, text);
      push(null);
    },
    remove: remove,
    state: function () { return { open: open, text: text, length: characters(text).length }; },
    listening: function () { return clients.length; }
  };
}

module.exports.create = create;
module.exports.describe = describe;
