# How a page takes part

A page (your TV app, or any web page on the same device) talks to the program over HTTP on 127.0.0.1, port 8823. Nothing else can reach that port.

Every request carries the query field `token`. The program takes it from `lib/app-token.txt` or from `run.js --page`. A wrong or missing token gets 403 and no body. Replies carry `Access-Control-Allow-Origin: *`. A POST body is JSON sent as `text/plain`, so the browser asks nothing before it.

## From the program: GET /events?token=&boot=&after=n

It is held open until there is something, at most 20 s. The answer is `{"boot":"<id>","last":n,"events":[...]}`.

- Ask again at once, with `after` = `last`.
- One request at a time: a newer one ends the older with an empty list.
- Another `boot` than before: the program has started anew. Take `last`, forget what you knew, and send your state again.
- An act that nobody fetches within 2 s is dropped. It never comes late.

Each event has `n` and `type`:

| Event | Meaning |
|---|---|
| `{type:'move', dir, glide, touch}` | one step: `left`, `right`, `up` or `down`. `glide` is true after the finger left. `touch` grows by one at each finger put down, so moves of one swipe share a number; compare it only with the last one |
| `{type:'lean', x, y}` | a small finger movement before a step, -1 to 1 |
| `{type:'press', name}` | `ok`, `back`, `tv`, `playpause` |
| `{type:'hold', name}` | `ok`, `back` |
| `{type:'skip', seconds}`, `{type:'subtitles', on}` | the video buttons |
| `{type:'text', text}`, `{type:'submit', text}` | the whole text of the field; Return |
| `{type:'code', code}` | the pairing code to show, or null to take it away |
| `{type:'tvkeys', state, why}` | the TV's permission: `idle`, `asking`, `ready`, `refused`, `silent`, `off`. `why`, when there is one, tells how far each attempt got |
| `{type:'settings', speed}` | the trackpad's speed |

`code`, `tvkeys` and `settings` are states. The newest of each is sent again when a page starts and after each `front: true`.

## From the page: POST /state?token=

Any of these; what is left out stays as it was. The answer is `{"ok":true}`.

- `front`: true when the page is shown, false when it is hidden. Send true again, at most once a second, when a real key of the TV's own remote reaches the page.
- `video`: null, or `{playing, position, duration, title, subtitlesOn, hasSubtitles}`, times in seconds. The iPhone then shows Play/Pause, skip and subtitles.
- `field`: `{open, text}`, the page's text field. The iPhone then shows its keyboard.
- `settings`: `{speed}`, 0.75, 1 or 1.35.
- `ask: true`: ask the TV for its permission. Only as an act of the owner.

## Who acts

- The page is in front when its last `front` was true and its request is open, or closed less than 3 s ago.
- In front, the page gets moves, OK, Back, TV, Play/Pause, skip and subtitles. Otherwise the TV gets them as its own keys; TV is then home, and skip and subtitles do nothing.
- Volume and mute always go to the TV.
- TV held is always the TV's home key. After it, everything goes to the TV until the page says `front: true` again, because the TV's menu may lie over the page.
- Outside the page, when the TV was never asked, the first OK, Back or TV press asks for its permission. After a start this waits until a page has told where it is (`front: false`, or `front: true` with its request for events), because before that the press may have been made in the page. Without a page's token there is no page, and the first press asks. After a refusal only TV held asks.
