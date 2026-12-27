# Notes on trackpad.js

How it was written: one author read the source of [betterstremio/origin](https://github.com/betterstremio/origin) (`src/core/swipe.c` and `swipe.h`, GPL-3.0) and of open-appleremote (MIT), and wrote a description of the behaviour in words, `trackpad-behaviour.md`. A second author, who had not opened the GPL-3.0 source, wrote the module from that description and from two recordings of a finger. The description and the recordings are not in this copy.

Units: the phone's field is 1000 by 1000; speed is in units per ms; time is the phone's own clock (`_ns`).

## What the recordings show

They were measured from recordings of one person's phone: calm swipes, fast swipes and a slow drag. The figures of that finger are not in this copy. What they showed:

- Messages are mostly 17 or 21 ms apart by the phone's clock while the finger moves.
- The phone may cut one swipe in two. The second stroke of a cut arrives 1 to 2 ms after the first one ends.
- A calm finger and a fast one do not overlap in their highest speed.
- At the lift they are apart over the last 150 ms. Over 100 ms they nearly touch, and over 60 ms they cross.
- Most fast swipes end on the edge of the field, and may slide along it.

## Rule A: travel to steps

Tiles lie next to each other, `STEP` apart, and the finger starts in the middle of one. So the first step comes after half a `STEP`, every other after a whole one. The way back is counted from the furthest point in the same manner, so three steps out are three steps back at a calm speed. A finger faster than `FAST` has its travel counted more, in proportion to its speed, up to `GAIN_MAX`.

| Value | Where it comes from |
|---|---|
| `STEP` 170 | Two sentences. "A few steps" for a calm swipe across the field (about 1000 units), and "single steps with time between" for a slow drag over about half of it. 170 gives about 6 and 3 |
| `FIRST` 85 | Half a `STEP`, by the picture of the tiles. Also the line between "moves a very little" and "a short, meant swipe": no recording shows either |
| `TURN` 170 | One `STEP` to the side, with less than half of that along the old direction. "Clearly turns" against "a small drift". My choice; no meant turn was recorded. The recorded slow drag drifts to the side less than this |
| `FAST` 1.8 | Just at the top of what the calm finger does. Below it, travel alone counts |
| `GAIN_MAX` 2 | "More steps than the calm swipe over the same distance". My choice: twice as many. It is reached at 3.6, below the top of all the fast swipes |
| `SPEED_MS` 50 | About three messages (17 or 21 ms apart), so that one odd message does not make a speed |

The first `FIRST` of a gesture is counted without gain, because no speed is known yet.

## Rule B: going on after the lift

The swipe goes on when the speed over the last `RELEASE_MS` seen is at least `FAST`. Time on the edge is left out, because it is unknown and not zero. Time without a message inside the field is a rest and does count. The pauses are one fixed row, each 1.2 times the one before, that ends at 240 ms. A faster swipe enters the row earlier: it starts quicker and lasts longer, and all end the same way. The first pause is never under 50 ms, and that is also the moment that a glide waits for the second half of a cut swipe.

| Value | Where it comes from |
|---|---|
| `FAST` 1.8 | The same value as in rule A. It also lies midway between the fastest calm and the slowest fast speed at the lift |
| `RELEASE_MS` 150 | The list above: 100 and 60 ms do not tell every fast swipe from a calm one |
| `RELEASE_MAX` 4 | "Up to a limit". Within the range of the fast lifts, so that the slower ones still differ |
| `GLIDE_STEPS` 2 | My choice: 4 steps after the slowest fast lift, 8 at the limit, about as many as a whole calm swipe gives |
| `GLIDE_GROW` 1.2, `GLIDE_LAST` 240 | "Further apart each time, and end by themselves". My choice: pauses from 67 to 240 ms, the last near the calm rhythm of one step in about 150 ms and clearly slower |
| `GLIDE_MAX_MS` 1300 | "Up to a limit". My choice: the full row lasts 1107 ms; this only cuts it when `gapMs` or `speed` makes it longer |

## Waiting steps

| Value | Where it comes from |
|---|---|
| `GAP_MIN` 50, `REST_MS`, `HOLD_MS`, `DOUBLE_MS` | Given by the page |
| `WAIT_MAX` 2 | "The number waiting is limited". Counted on the finger's clock, so late messages change nothing. 2 is a tenth of a second at the smallest gap |
| `BURST_MAX` 10 | Steps held when messages arrive in a heap. The most a recorded swipe gives under the finger at speed 1.35 is below it; half a second at the smallest gap |
| `LATE_MS` 70 | How long after its time a waiting step goes out when no message comes. The page says messages are late; the largest delay beside the phone's clock in the recordings is just below this |

Steps still waiting on the finger's clock at the lift are dropped: the glide, or nothing, takes their place.

## Where the page left a choice

- **1 second without a message** ends a gesture by time of arrival or by `_ns`, whichever shows it first.
- **A double TV press:** the 300 ms run from the first release to the second press down.
- **Another button while a TV press waits:** the TV press is sent first, so the order stays.
- **A move without a finger down**, for example after `stop()`, gives nothing until the next finger down.
- **Everything in one heap:** when two swipes arrive together, the new touch drops the waiting steps of the first ("nothing of the old swipe comes after the new touch"). The same-steps rule therefore holds for each swipe, not for two at once.
- **Beyond the edge** has no limit of its own except the 1 second: a fast finger that stays there 0.9 s and lifts still goes on.

## Not certain

- A very fast finger that brakes to rest in under about 200 ms and lifts at once can still go on: over 150 ms it looks like a fast swipe that slows at its end.
- `TURN`, the way back, the lean and a finger that rests are tested with made-up swipes only.
- Nothing here was tried on a TV.

## Tests

`node test/test-trackpad.js` runs all checks with made-up swipes; the checks of the recordings are skipped, because the recordings are not here. Another module can be given as an argument: 35 faults were planted one at a time that way, and each turned at least one check red.
