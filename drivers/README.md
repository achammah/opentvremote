# Writing a driver for a TV

A driver is one file here. It turns names of keys into what one brand of TV understands. Everything from Apple's side
(pairing, trackpad, keyboard, what plays) is in `lib/` and knows no brand.

`print.js` is the shortest driver: it prints. `samsung.js` is a real one.

A driver exports `create(options)`, which returns:

| Function | What it does |
|---|---|
| `key(name)` | sends one key. Returns true only when it went out. Names: `left right up down ok back home playpause volup voldown mute` |
| `ask()` | asks the TV for its permission, as an act of the owner. Returns true when a request was started. A TV that needs none returns false |
| `state()` | `{ state }`, one of the words below |
| `stop()` | closes everything |
| `text(value)`, `submit(value)` | optional: the whole text of the TV's own field at each change, and Return |

| State | Meaning |
|---|---|
| `ready` | keys go out |
| `idle` | the TV was never asked. The first OK, Back or TV press on the phone then calls `ask()` |
| `asking` | the TV shows its question |
| `refused`, `silent` | the owner said no, or did not answer |
| `off` | the TV cannot be reached |

`options` holds:

- `hosts`, `port`, `name`: where the TV is, and the name it shows when it asks;
- `loadToken()`, `saveToken(text)`: a permission to keep over a restart. `''` means that the TV refused it. Never print it;
- `changed()`: call it when `state()` changes;
- `field(open, text)`: call it when a text field opens or closes on the TV itself. The phone then shows its keyboard;
- anything given after `--driver-option` on the command line.

Three rules that keep a remote pleasant:

- A key that cannot be sent now is dropped, never kept for later.
- The TV is asked only when `ask()` is called.
- An error is caught in the driver, or the state becomes `off`. Pairing goes on either way.

Check a new driver against a stand-in of its TV on 127.0.0.1, as `test/test-samsung.js` does with `test/tv-stand-in.js`.
