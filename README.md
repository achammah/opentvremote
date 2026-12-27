<p align="center">
  <img src="docs/media/banner.webp" width="100%" alt="opentvremote: a finger moves on the trackpad of a phone, and the choice on a TV moves with it">
</p>

<h3 align="center">Your iPhone already has a TV remote. Use it on a TV that is not Apple’s.</h3>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-FF4310?style=flat-square" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/packages_to_install-0-FFD400?style=flat-square" alt="No packages to install">
  <img src="https://img.shields.io/badge/node-4.4_and_newer-1A0B5E?style=flat-square" alt="Node 4.4 and newer">
  <img src="https://img.shields.io/badge/internet_service-none-00A88A?style=flat-square" alt="No internet service">
</p>

<p align="center">
  <a href="#try-it-in-one-minute">Try it</a> ·
  <a href="#control-a-samsung-tv">Samsung TV</a> ·
  <a href="#put-it-inside-your-own-tv-app">Your own TV app</a> ·
  <a href="#add-another-brand">Another brand</a> ·
  <a href="#what-works-today">What works today</a>
</p>

Every iPhone has an Apple TV remote in Control Center. **opentvremote** makes another TV appear in its list. Choose the TV, type a code once, and swipe.

- **Nothing to install on the phone.** It is the remote Apple put there.
- **Nothing leaves your home.** No account, no cloud. The phone talks to it over an encrypted connection on your Wi-Fi.
- **Nothing to download but this.** Plain JavaScript, ciphers included, small enough to run inside a TV of 2017.

## Try it in one minute

No TV needed. You need [Node](https://nodejs.org) and an iPhone on the same Wi-Fi.

```sh
git clone https://github.com/achammah/opentvremote.git
cd opentvremote
node run.js --name "Test TV"
```

Open the remote on the iPhone, choose **Test TV** and type the code from your terminal. Swipe and press: each move is printed.

## What each control does

<img src="docs/media/map.webp" width="100%" alt="Swipe moves, a press is OK, Back is back, the TV button is home, Volume is the TV's volume, the keyboard types into your own TV app">

Skip 10 seconds, subtitles and the keyboard need [your own TV app](#put-it-inside-your-own-tv-app), because a TV gives no other program its video or its text field.

## Control a Samsung TV

Run it on a computer that stays on:

```sh
node run.js --driver samsung --host <address of the TV> --name "Living room" --state remote.json
```

1. Choose **Living room** on the iPhone and type the code.
2. Press OK once. The TV asks about "iPhone remote": allow it with the TV's own remote.
3. Done. `remote.json` keeps the pairing for the next start.

> [!IMPORTANT]
> `remote.json` holds secret keys. Keep it private. To forget everything, stop the program and delete the file.

Refused by mistake? Hold the TV button on the iPhone, and the TV asks again.

## Put it inside your own TV app

This is where it is at its best. The program runs in the background of your Samsung app, with no computer. Your app gets swipes with their glide, presses, skip, subtitles and typed text. It tells the iPhone what plays.

- [docs/page.md](docs/page.md): how your page receives the moves
- [docs/tizen.md](docs/tizen.md): how to pack it in a Samsung app
- [example/index.html](example/index.html): a small page to start from

```sh
node run.js --page mytoken
open "example/index.html#mytoken"
```

## How it works

<img src="docs/media/how.webp" width="100%" alt="The iPhone sends an encrypted message to opentvremote, which sends the TV's own keys to the TV">

| Step | File |
|---|---|
| Announce the TV on the network, as an Apple TV does | `lib/mdns.js` |
| Pair with the iPhone and open the encrypted connection | `lib/companion.js` |
| Turn a finger into steps and glides | `lib/trackpad.js` |
| Decide who gets a press: your app, or the TV | `lib/remote.js` |
| Say it in the words of one brand | `drivers/` |

## Add another brand

Samsung is the only brand today. A brand is **one file with four functions**: `key`, `ask`, `state` and `stop`. Pairing, trackpad and keyboard stay the same. Start from [drivers/README.md](drivers/README.md). LG, Sony, Philips and Android TV are open for you.

## What works today

It is young. This is what was used for real, with one iPhone and one Samsung Frame of 2017.

| | On the real TV | In the tests |
|---|:---:|:---:|
| Pairing with a code | ✅ | ✅ |
| Swipes, OK and Back inside a TV app | ✅ | ✅ |
| Typing into a TV app | ✅ | ✅ |
| Play/Pause, skip and subtitles in a TV app | not confirmed | ✅ |
| A computer that drives the whole TV | not tried | ✅ |
| The app itself opening the TV's home menu | ❌ | ✅ |

The ❌: that TV closes the connection when the program runs on the TV itself. From a computer, the TV answers.

**Also good to know**

- The phone and the program must be on the same network.
- A TV that is off is not turned on.
- Apple can change its remote at any time, and then this stops working.
- Ports: 49153 for the iPhone, 8822 for the status, 8823 for a page on the same device.

## Tests

```sh
node test/all.js
```

About 5 minutes. No TV and no iPhone; `openssl` must be installed.

## Thanks

This stands on [pyatv](https://github.com/postlund/pyatv), [atvr4samsung](https://github.com/vb3/atvr4samsung), [open-appleremote](https://github.com/a-funk/open-appleremote), [srptools](https://github.com/idlesign/srptools) and [TweetNaCl](https://tweetnacl.cr.yp.to/). What comes from each is in [CREDITS.md](CREDITS.md), and how the trackpad was written in [lib/NOTES.md](lib/NOTES.md).

## Licence

[MIT](LICENSE). Made by [Assem Chammah](https://github.com/achammah).

<sub>Apple, Apple TV and iPhone are trademarks of Apple Inc. Samsung and Tizen are trademarks of their owners. This project has no connection to Apple or Samsung, and neither has approved it.</sub>
