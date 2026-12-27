# What this stands on

| Project | Licence | What comes from it | Text |
|---|---|---|---|
| [pyatv](https://github.com/postlund/pyatv) | MIT | the formats of the messages, their constants, the button numbers | [licenses/pyatv.txt](licenses/pyatv.txt) |
| [atvr4samsung](https://github.com/vb3/atvr4samsung) | MIT | the order of the pairing, the answers to the iPhone, the announced records, the names of the Samsung TV's events. Its receiver is itself derived from pyatv | [licenses/atvr4samsung.txt](licenses/atvr4samsung.txt) |
| [open-appleremote](https://github.com/a-funk/open-appleremote) | MIT | read for how such a trackpad behaves; `lib/trackpad.js` was then written from a description in words | [licenses/open-appleremote.txt](licenses/open-appleremote.txt) |
| [srptools](https://github.com/idlesign/srptools) | BSD-3-Clause | the order of the sums in the pairing's SRP (`lib/srp.js`) | [licenses/srptools.txt](licenses/srptools.txt) |
| [TweetNaCl](https://tweetnacl.cr.yp.to/) | public domain | the layout of the curve arithmetic (`lib/x25519.js`, `lib/ed25519.js`) | none needed |

The trackpad (`lib/trackpad.js`): one author read the GPL-3.0 source of [betterstremio/origin](https://github.com/betterstremio/origin) and described the behaviour in words; a second author, who had not opened that source, wrote the module from the description and from recordings of a finger. See [lib/NOTES.md](lib/NOTES.md).

The code was written new in JavaScript; none of their files is included.

The test values in `test/vectors.json` are the published ones of RFC 7539, 7748 and 8032; those for HKDF were made with Node, those for SRP with srptools.
