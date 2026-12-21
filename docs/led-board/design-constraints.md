# KC Streetcar LED board: design constraints

_Exported from the Claude Doc on Dec 21, 2026._

The board is a 440 × 140 mm north-up map of the whole route. The front carries only artwork and lights; every part sits on the back and is assembled by JLCPCB.

## Board

| Constraint | Value |
| --- | --- |
| Outline | 440 × 140 mm rectangle (616 cm²) |
| Hard limits | Under 650 cm² (JLCPCB’s large-board fee); longest side 460 mm or less (assembly limit) |
| Orientation | North-up portrait, hung on a wall |
| Stack | 4 layers, 1.6 mm FR4: front art, GND plane, 5 V plane, back parts |
| Surface finish | ENIG (gold) |
| Mounting | 6 × M3 holes for standoffs into a frame |
| Front side | Artwork and LED openings only: no parts, no signal traces |
| Back side | All parts, machine-assembled, no hand soldering |

## Map and LED layout

| Constraint | Value |
| --- | --- |
| Map scale | 1:22,600 (1 mm ≈ 22.6 m), geographic, not stretched |
| Map area | 400 × 57 mm, with 20 mm margins top and bottom |
| LED part | SK6812MINI-E, reverse-mounted on the back, shining through a cutout |
| Rows | Two rows, one per direction, 6 mm apart (3 mm each side of the centreline) |
| Which row | West (left) row: trains heading toward UMKC. East (right) row: trains heading toward Riverfront |
| River Market loop | One row per one-way leg, drawn on its own track with no offset |
| Pitch along a row | 5.0 mm (about 113 m of track per LED) |
| Minimum LED spacing | 4.0 mm centre to centre, anywhere on the board |
| Track LEDs | About 87 per direction |
| Stop LEDs | 20, one per stop, between the two rows |
| Total | About 190 LEDs |

## LED colours and brightness

The row a train lights shows its direction, so colour is free to experiment with. Every colour below is a setting, changed without reflashing.

| Element | Starting point |
| --- | --- |
| Train (head LED) | One colour for both directions, to be chosen by experiment |
| Train tail | The LED behind the head, about 25% brightness |
| Stop LEDs | Dim; same colour as trains or a different one, to be decided |
| Trains with no direction (deadheads) | Dim white |
| No Wi-Fi | Both terminus stop LEDs pulse blue |
| Data error | Both terminus stop LEDs pulse amber |
| Overnight, no trains for 10 minutes | All off |
| Global brightness | 10–15% |
| Current cap | 2 A in firmware, from a 5 V 3 A supply |

## Front artwork

The front is drawn from the same route data as the LEDs, so the printed lines and the lights always line up.

**What’s on it**

- The two route lines and the River Market loop.
- A marker and a name for each of the 20 stops.
- The Missouri River and a few major streets or highways for orientation.
- A title, a north arrow and a scale bar.
- “© OpenStreetMap contributors”, required for the river and street data.

**How it’s made**

| Element | Finish |
| --- | --- |
| Background | Soldermask: purple (to match the streetcars) or black, chosen after the test coupon |
| Labels, stop names | White silkscreen, no smaller than JLCPCB’s minimum; final height chosen after the coupon |
| River, stop markers | Exposed gold (ENIG) copper |
| Glow areas | Bare FR4, cleared on all four layers, only right next to an LED (light travels about 15 mm at most) |
| LED openings | The LED’s cutout; final size chosen after the coupon |

## Back side

| Constraint | Value |
| --- | --- |
| Controller | ESP32-S3-DevKitC-1, plugged into two 1 × 22 female headers near a board edge |
| Antenna | Module antenna end past the board edge or over a copper-free area |
| Power in | USB-C at the bottom edge, so the cable drops straight down |
| LED wiring | Three chains: west row, east row, stops |
| Standoffs | Tall enough to clear the DevKit on its headers; check in KiCad’s 3D viewer |

## Still to decide

- Soldermask colour, purple or black: after the test coupon.
- LED cutout size and stop-name text height: after the test coupon.
- Train colour, and whether stop LEDs use a different one: by experiment on the desk prototype.
- Whether the 20 stop LEDs go on the first board.
