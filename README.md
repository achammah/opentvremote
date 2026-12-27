# opentvremote

Your iPhone has an Apple TV remote built in. This program makes a TV of another brand show up in it. You choose the TV on the iPhone, type a code once, and the remote works: buttons, trackpad, volume, and the keyboard.

No app on the phone, no account, no service on the internet. It is plain JavaScript for Node, with no package to install.

## State of this copy

It is complete, but young. The trackpad was written new for it: how far a finger goes for one step was set from recordings of one person with one iPhone, and nobody has tried it on a TV yet. Where each value comes from is in [lib/NOTES.md](lib/NOTES.md).

## What was tried, and what was not

| Part | On a real TV and iPhone | On a computer |
|---|---|---|
| Pairing with the code | yes | yes |
| Typing from the iPhone's keyboard | yes | yes |
| What the iPhone's buttons send | yes, recorded | yes |
| The trackpad, written new | no, never | yes, with recordings and made-up swipes |
| Everything else | not proven | yes, with a scripted phone and a stand-in TV |

The one TV that was tried is a Samsung Frame of 2017 (Tizen 3.0). Samsung is the only brand with a driver. Other brands need one: see [drivers/README.md](drivers/README.md).

## What you need

- An iPhone with the Apple TV remote in Control Center.
- Node. Tested with 4.4.3, which a TV of 2017 has, and with 24.
- One of these two, on the same network as the iPhone:
  - a computer at home that is always on, or
  - the TV itself, if it is a Samsung with Tizen: see [docs/tizen.md](docs/tizen.md).

## Try it without a TV

    node run.js --name "Test TV"

Open the remote on the iPhone, choose "Test TV", and type the code that the program prints. Each press is printed. No TV gets anything.

## Use it with a Samsung TV

    node run.js --driver samsung --host <address of the TV> --name "Living room" --state <file>

1. Choose "Living room" in the iPhone's remote and type the code that the program prints.
2. Press OK on the iPhone. The TV asks once whether to allow "iPhone remote". Allow it with the TV's own remote.
3. That is all. `--state` keeps the pairing and the TV's permission for the next start.

If you refused by mistake, hold the TV button on the iPhone: the TV asks again.

The file given with `--state` holds secret keys. Keep it where nobody else reads it. To forget everything, stop the program and delete the file.

## The buttons

| On the iPhone | On the TV |
|---|---|
| OK, Back | OK, Back |
| Trackpad | arrow keys |
| TV button | home |
| Play/Pause | play |
| Volume, mute | the same |
| Skip 10 s, subtitles | only with your own page |
| Keyboard | only with your own page, or a driver that knows the TV's text field |

## Your own page or app

An app page on the same device can take part. While it is in front it gets the moves, the buttons and the typed text, and it tells the iPhone what plays. See [docs/page.md](docs/page.md). A small page to look at:

    node run.js --page mytoken
    open example/index.html#mytoken

## Limits

- The iPhone and the program must be on the same network.
- The iPhone shows the TV as an Apple TV. Apple can change how its remote talks at any time, and then this stops working.
- A Samsung TV that is off is not turned on.
- Port 49153 is for the iPhone, 8822 for the status, 8823 for a page on the same device. The status never tells the pairing code or a text to another device.

## How it works

1. `lib/mdns.js` announces the TV on the network, as an Apple TV does.
2. `lib/companion.js` pairs with the iPhone and opens an encrypted connection. The ciphers are in `lib/`, checked against published test values.
3. `lib/remote.js` decides who gets a press: the page in front, or the TV.
4. A driver in `drivers/` turns it into what the TV understands.

Everything in `lib/` knows no brand of TV.

## Tests

    node test/all.js

They use 127.0.0.1 only, need no TV and no iPhone, and take about 5 minutes. `openssl` must be installed.

## Credits and licence

MIT, see [LICENSE](LICENSE). It stands on the work of pyatv, atvr4samsung, open-appleremote, srptools and TweetNaCl: see [CREDITS.md](CREDITS.md).

Apple, Apple TV, iPhone and Siri are trademarks of Apple Inc. Samsung and Tizen are trademarks of their owners. This project has no connection to Apple or Samsung, and neither has approved it.
