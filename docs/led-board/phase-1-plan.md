# KC Streetcar LED board: Phase 1 plan

_Exported from the Claude Doc on Dec 21, 2026._

## Summary

Phase 1 ends with one working board on the wall: a 440 × 140 mm PCB map of the whole route with about 194 reverse-mount RGB LEDs, showing every streetcar live from your own backend. Expect roughly 8–10 weeks of part-time work and $350–550 all-in, most of it the assembled boards.

Phase 1 covers six pieces of work:

1. A small `/api/board/v1` endpoint on your existing Express backend.
2. A desk prototype on a plain LED strip, to finish the firmware before any PCB exists.
3. A board generator script that turns `streetcarRoute.json` into LED positions, map artwork and the firmware’s LED table.
4. A cheap test coupon PCB to check how the LEDs, colours and artwork look before the expensive order.
5. The v1 board itself, assembled by JLCPCB, with an off-the-shelf ESP32-S3 dev board plugged into the back.
6. Bring-up, framing and hanging.

Phase 2 is out of scope here: moving the ESP32 module and USB-C programming onto the board, an ambient light sensor, over-the-air updates, and stop-arrival animations driven by your predictions feed.

| Decision | Choice | Reason |
| --- | --- | --- |
| Layout | Geographic, north up, scale 1:22,600 | The route spans 9.0 km north–south but only 1.3 km east–west, so 400 mm of map height leaves it 57 mm wide |
| Board | 440 × 140 mm, 4 layers, 1.6 mm, ENIG finish | Stays under JLCPCB’s 650 cm² large-board assembly fee and its 460 × 500 mm assembly limit ([pricing](https://jlcpcb.com/help/article/pcb-assembly-price), [capabilities](https://jlcpcb.com/capabilities/pcb-assembly-capabilities)) |
| LEDs | SK6812MINI-E, reverse-mounted on the back; about 87 per direction at 5 mm pitch plus 20 stop LEDs | One LED covers about 113 m of track, and every part sits on one side |
| Controller | ESP32-S3-DevKitC-1 on headers | No radio or USB design risk in the first board |
| Data | The server sends distance along the route; the board maps it to LEDs with a generated table | The route geometry has one source of truth |

## What the kc-streetcar code already provides

Most of the hard software is already done: the backend snaps every GPS fix to the route and knows its distance along the line. The board can reuse that rather than repeat it.

- **Route geometry.** `backend/src/data/streetcarRoute.json` holds two polylines (391 and 392 vertices, each about 9,890 m) and 20 stops, Riverfront to UMKC. The bounding box is about 9,040 m north–south by 1,295 m east–west.
- **One-way loop.** The two polylines are identical except in the River Market loop, where they split by up to about 178 m (chainage roughly 1,264–1,757 m). The board draws that stretch as two separate single tracks.
- **Chainage.** `locateOnRoute()` in `backend/src/lib/routeGeometry.ts` returns `pathIdx`, `distAlongM` (metres from the north end) and `offsetM` for any lat/lon. The new endpoint calls it directly.
- **Direction.** `direction_id` 0 means toward Riverfront and 1 means toward UMKC (`frontend/src/lib/tripDirection.ts`). The board uses this value to pick which row a train lights; both directions share one colour.
- **Live data without the database.** `/api/vehicles/live` serves from the in-memory buffer in `positionBuffer.ts`, so board polling never wakes Neon.
- **Off-route threshold.** The frontend stops snapping beyond 120 m (`MAX_SNAP_METERS`). The board uses the same cut-off.

One hard constraint comes from the README: Swiftly allows 180 requests per 15 minutes, and production already uses 120. **The board must only ever call your backend, never Swiftly.**

The frontend’s heading logic in `useAnimatedVehicles.ts` matters less here. On the board, direction is shown by which row of LEDs lights, not by colour, so `direction_id` is enough. Vehicles with no `direction_id` (deadheads) are drawn dim white, on the row their feed bearing points along.

## Board design targets

The board is a tall, north-up geographic map at 1:22,600: 400 mm of map plus 20 mm margins top and bottom, with stop names set to either side of the line. These numbers come from resampling your route JSON at each candidate scale and pitch.

| Target | Value | Note |
| --- | --- | --- |
| Board outline | 440 × 140 mm (616 cm²) | 650 cm² is the large-board assembly fee threshold; 460 mm is the longest side JLCPCB’s standard assembly line takes |
| Map scale | 1:22,600 (1 mm ≈ 22.6 m) | Route drawn 400 mm tall and 57 mm wide |
| Track length on the board | About 438 mm per direction | Each polyline is about 9,890 m |
| LED pitch along a track | 5.0 mm (about 113 m of track per LED) | 4.5 mm gives about 97 per direction; 6 mm gives about 72 |
| Track LEDs | About 87 per direction, about 170 total after spacing fixes | Exact count comes from the generator |
| Stop LEDs | 20, one per stop, between the two tracks | Lit dim in Phase 1; used for arrival animations in Phase 2 |
| Track separation | Each track offset 3 mm from the centreline (6 mm apart) | Toward-Riverfront trains on the east row, toward-UMKC on the west, matching right-hand running |
| Minimum LED spacing | 4.0 mm centre to centre | The SK6812MINI-E body is 3.2 × 2.8 mm |
| Total LEDs | About 190 |  |

Two stretches break the simple “two parallel rows” layout, and the generator has to handle both:

- **River Market loop (chainage about 1,264–1,757 m).** The tracks are one-way and up to 178 m (about 8 mm on the board) apart. A ±3 mm offset there makes LEDs collide, down to 0.95 mm apart in the test run. Inside the loop, each direction’s LEDs sit on their own polyline with no offset.
- **Riverfront curves (chainage about 170–510 m).** Offsetting tight curves squeezes the inner row, and the test run found pairs 2.5–3.8 mm apart. The generator drops or slides LEDs until every pair is at least 4.0 mm apart, and logs each change.

The map is north-up portrait by default. Turning it to landscape changes only the generator’s rotation, but decide before layout starts.

## Backend: the board endpoint

Add one read-only route, `GET /api/board/v1`, that returns each vehicle’s distance along the route instead of its lat/lon. It reads the same in-memory buffer as `/live`, so it adds no Swiftly calls and no database load.

**The board reads your backend, never Swiftly**

```mermaid
flowchart LR
  swiftly["Swiftly feed<br/>GTFS-Realtime"] --> poller["Poller<br/>every 15 s"]
  poller --> buffer["Memory buffer<br/>latest per vehicle"]
  buffer --> web["Website API<br/>/api/vehicles/live"]
  buffer --> board["Board API (new)<br/>/api/board/v1"]
  route["Route geometry<br/>streetcarRoute.json"] -- "locateOnRoute()" --> board
  board --> esp["ESP32-S3<br/>polls every 10 s"]
  esp --> chains["3 LED chains<br/>east, west, stops"]
  route --> gen["Board generator<br/>Python, hardware/"]
  gen --> ledmap["led_map.h<br/>LED chainage table"]
  gen --> kicad["KiCad board<br/>placements + art"]
  ledmap -- "compiled in" --> esp
```

The route JSON feeds both sides: the backend turns GPS fixes into chainage, and the generator turns the same geometry into LED positions, so the two always agree.

```json
{
  "v": 1,
  "routeHash": "9f3c1a2b",
  "generatedAt": "2026-12-21T18:00:05Z",
  "vehicles": [
    { "id": "803", "dir": 1, "path": 1, "distM": 4821.3, "offM": 6.2, "speedMps": 7.1, "ageS": 9 },
    { "id": "806", "dir": 0, "path": 0, "distM": 8110.0, "offM": 3.9, "speedMps": 0.0, "ageS": 14 }
  ]
}
```

The implementation is a new router file of about 40 lines:

- Map `getLatestPositions()` through `locateOnRoute(lat, lon)`.
- Drop vehicles with `offM` over 120 m, matching the frontend’s snap limit.
- Send `dir: null` for vehicles with no `direction_id`, plus a `bearing` field, so the board can still place deadheads.
- `ageS` is seconds since `feed_timestamp`. The board fades vehicles older than 120 s and drops them after 300 s, matching the buffer’s 5-minute eviction.
- `routeHash` is the first 8 hex characters of a SHA-256 of `streetcarRoute.json`, taken after converting CRLF line endings to LF. Git checks the file out as CRLF on Windows and LF on Linux, so hashing the raw bytes would never match; the generator must do the same. The firmware’s generated LED table carries the same hash, so a route change is caught instead of silently misplacing trains. It plays the same role as your `npm run check:geometry`.
- Set `Cache-Control: max-age=5` and keep the response small: about 100 bytes per vehicle.

Why distance rather than LED numbers: the server stays unaware of any board, and the board can move trains smoothly between polls using `speedMps`. The LED layout lives only in the generator’s output.

CORS doesn’t matter for the ESP32. Your current `/live` endpoint has no auth, so this one doesn’t need it either. If you add auth later, a static header token stored in the firmware’s settings is enough.

## Hardware

Every component goes on the back of the board, so the front is pure artwork and JLCPCB assembles everything on that one side, through-hole parts included, so nothing needs hand-soldering. Standard PCBA covers through-hole parts at about $0.016 per joint plus $3.58 per order. The circuit has four small blocks: power in, the controller, a level shifter, and three LED chains.

### LEDs

Use the [SK6812MINI-E](https://jlcpcb.com/partdetail/OPSCOOptoelectronics-SK6812MINIE/C5149201) (LCSC C5149201). It is a reverse-mount addressable RGB LED: it solders to the back and its body sits in a cutout, shining through to the front. Adafruit uses the same part on its NeoKey boards and sells it as [product 4960](https://www.adafruit.com/products/4960), but you won’t need loose ones: JLCPCB also assembles the test coupon.

What matters from the [datasheet](https://akizukidenshi.com/goodsaffix/sk6812mini-e.pdf):

- 4.5–5.5 V supply, about 12 mA per colour channel, 800 kHz data, WS2812-compatible timing.
- A capacitor is required next to each LED: use 100 nF.
- Moisture sensitivity level 5a: 24 hours out of the bag before it needs baking. JLCPCB handles this, since it stores and places the parts.
- At JLCPCB it is an extended part, “Standard PCBA only”, rated high assembly difficulty. Check stock when you order.

Alternatives considered: front-mounted WS2812B-2020 LEDs, as on [this Sydney rail map board](https://community.element14.com/challenges-projects/project14/spring-clean/b/spring-clean-projects-2026/posts/sydney-rail-network-live-map?pifragment-7298=1). That needs parts on the art side. [TrainTrackr](https://www.traintrackr.co.uk/product/mta3) uses single-colour 0805 LEDs driven by matrix chips. That is cheaper per LED but gives up per-train colour.

### Three LED chains

Split the LEDs into three daisy chains, each on its own ESP32 pin: the east row (toward Riverfront, about 85 LEDs), the west row (toward UMKC, about 85), and the 20 stop LEDs. A dead LED then blanks only the rest of its own chain, not the whole board. FastLED drives several pins at once without trouble.

### Controller

An [ESP32-S3-DevKitC-1](https://docs.espressif.com/projects/esp-dev-kits/en/latest/esp32s3/esp32-s3-devkitc-1/user_guide.html) plugs into two 22-pin female headers on the back.

- Feed the DevKit’s 5V pin from the board through a Schottky diode. The DevKit’s 5V pin puts out about 4.7 V when it runs on its own USB ([pinout notes](https://deepbluembedded.com/esp32-s3-pinout-devkitc-1-datasheet-schematic/)), so the diode stops a laptop’s USB port from trying to power the LEDs while you flash it.
- Use GPIO 4, 5 and 6 for the three chains. Avoid the strapping pins (0, 3, 45, 46), the USB pins (19, 20) and, on PSRAM variants, 35–37.
- Place the DevKit at a board edge, with the module’s antenna end past the edge or over a copper-free area of the main board.

### Level shifter

The LEDs expect 5 V logic and the ESP32 outputs 3.3 V. Use one 74AHCT125 quad buffer powered from 5 V, which reads 3.3 V inputs correctly ([Adafruit’s level-shifting guide](https://learn.adafruit.com/neopixel-levelshifter/shifting-levels), [74AHCT125](https://www.adafruit.com/products/1787)). Three channels drive the chains; tie the fourth input low. Add a 330 Ω series resistor on each output, within Adafruit’s suggested 300–500 Ω ([best practices](https://learn.adafruit.com/adafruit-neopixel-uberguide/best-practices)).

### Power

Power comes from a USB-C receptacle, wired power-only with 5.1 kΩ resistors on CC1 and CC2, from any 5 V 3 A USB-C charger.

- Worst case is about 6.8 A: 190 LEDs × about 36 mA at full white. The firmware caps current at 2 A, and in practice a handful of trains at 10–15% brightness draws well under 1 A.
- Each LED’s controller draws about 1 mA even when dark, so expect about 0.2 A at idle.
- Add a 1000 µF bulk capacitor at the input, as [Adafruit recommends](https://learn.adafruit.com/adafruit-neopixel-uberguide/power?view=all), and a 2.5 A-hold resettable fuse.
- The 5 V and GND inner planes carry current to every LED, so no extra power injection is needed on a 440 mm board.

### Parts list (per board)

| Part | Qty | Notes |
| --- | --- | --- |
| SK6812MINI-E LED | about 190 | LCSC C5149201, extended part |
| 100 nF 0402 capacitor | about 190 | One per LED; JLCPCB basic part |
| 74AHCT125 quad buffer | 1 | Level shifter |
| 330 Ω resistor | 3 | Series on each data line |
| 1000 µF 6.3 V+ capacitor | 1 | Bulk capacitor at power input |
| USB-C receptacle (power-only) + 2 × 5.1 kΩ | 1 | 5 V input |
| Resettable fuse, 2.5 A hold | 1 | Input protection |
| Schottky diode | 1 | Board 5 V to DevKit 5V pin |
| 2 × 22-pin 2.54 mm female headers | 2 | Through-hole, fitted by JLCPCB; the DevKit plugs in. Check a 1 × 22 female header is in JLCPCB’s library |
| Test pads | about 6 | DOUT at chain ends and midpoints |
| M3 mounting holes | 6 | For standoffs |

## PCB workflow

Treat the board like a build artifact: one Python generator, in a new `hardware/` folder of the repo, produces the netlist, the LED placements, the artwork and the firmware’s LED table from `streetcarRoute.json`. KiCad is then used only for the support circuit, routing and checks.

### Generator outputs

- **`leds.csv`**: reference, x/y in mm, rotation, chain, index in chain, chainage in metres and path, for every LED and its capacitor.
- **Netlist.** [SKiDL](https://pypi.org/project/skidl/) writes the circuit as Python (190 chained LEDs, their capacitors and the support parts) and exports a KiCad 9 or 10 netlist. Drawing 190 LEDs by hand in the schematic editor is the alternative.
- **`place.py`**: run with KiCad’s bundled Python. It opens the `.kicad_pcb`, moves each footprint by reference with the `pcbnew` API ([KiCad 9 Python docs](https://docs.kicad.org/doxygen-python-9.0/namespaces.html)), and adds the LED cutouts. The SWIG `pcbnew` API is in maintenance mode, and new work goes to the IPC API, which needs KiCad running ([kicad-python](https://github.com/f4ah6o/kicad-python)). For a run-once placement script, SWIG is simpler.
- **`art_*.svg`**: one file per layer (front silkscreen, front copper, front mask openings), imported with *File → Import → Graphics* ([walkthrough](https://community.element14.com/members-area/b/blog/posts/kicad-6---creating-pcb-art-and-badges), [Hackaday overview](https://hackaday.com/2022/01/08/advanced-pcb-graphics-with-kicad-6-and-inkscape)).
- **`led_map.h`**: per chain, the sorted chainage of every LED and the route hash, for the firmware.

### Layer plan (4 layers, 1.6 mm, ENIG)

| Layer | Use |
| --- | --- |
| Front copper + mask + silkscreen | Artwork only: route lines, stop markers, river, labels. No signals. ENIG gives exposed copper a gold finish. |
| Inner 1 | Solid GND plane |
| Inner 2 | Solid 5 V plane |
| Back copper | All parts, the three data chains, short power stubs by via to the planes |

### Artwork

- Route lines and stops come straight from your JSON. The river, highways and a few street names come from OpenStreetMap; put “© OpenStreetMap contributors” in the silkscreen, as its [licence](https://www.openstreetmap.org/copyright) requires.
- Inner copper planes block light. Any area meant to glow through bare FR4 must be cleared on all four layers, so the coupon needs the same 4-layer stack as the real board.
- FR4 carries light only about 15 mm sideways ([Hackaday](https://hackaday.com/2019/08/19/fail-of-the-week-how-not-to-light-pipe)). Glow effects only work right next to an LED.
- Black soldermask may come on a more opaque FR4 grade ([Hackaday](https://hackaday.com/2020/01/13/the-way-of-the-pcb-artist-how-to-make-truly-beautiful-circuit-boards)). JLCPCB offers purple at no extra cost on most orders ([JLCPCB](https://jlcpcb.com/blog/pcb-solder-mask-colors-performance)). Decide after the coupon.
- Check minimum silkscreen line width and text height on JLCPCB’s [capabilities page](https://jlcpcb.com/capabilities/pcb-capabilities) before you size stop names.

### Footprint

A SK6812MINI-E footprint with its cutout has been [submitted to KiCad’s library](https://gitlab.com/kicad/libraries/kicad-footprints/-/merge_requests/3331), checked against Adafruit’s open-source NeoKey board. Compare its cutout with the datasheet’s recommended PCB dimensions before using it, and test it on the coupon.

### Routing and checks

1. Route each chain’s DIN→DOUT link on the back layer; at 5 mm pitch each link is a short straight trace. Power and ground go straight down to the planes by via at each LED.
2. Run DRC against JLCPCB’s rules.
3. Export Gerbers, BOM and the placement (CPL) file with [kicad-jlcpcb-tools](https://zudopd.netlify.app/pj/zudo-pd/docs/how-to/kicad-jlcpcb-tools) or the [Fabrication Toolkit](https://github.com/bennymeg/Fabrication-Toolkit). Both correct the rotation mismatches between KiCad footprints and JLCPCB’s library.
4. In JLCPCB’s placement preview, check the LED and the 74AHCT125 orientation by eye before paying. Most assembly failures are a rotation offset.
5. Order 5 boards with 2 assembled, standard PCBA, **bottom side**. JLCPCB’s standard build time is 4 days or more, plus shipping ([capabilities](https://jlcpcb.com/capabilities/pcb-assembly-capabilities)).

## Firmware

The firmware polls `/api/board/v1` every 10 seconds, moves each train along its track between polls, and draws at about 30 frames per second. It runs unchanged on the desk prototype and on the v1 board; only `led_map.h` differs.

**Stack:** PlatformIO, the Arduino core for ESP32-S3, [FastLED](https://github.com/FastLED/FastLED) (its ESP32 RMT driver handles the three chains), ArduinoJson, and WiFiManager for first-time Wi-Fi setup through a captive portal.

### Main loop

1. **Fetch** every 10 s over HTTPS. Your backend refreshes every 15 s, so 10 s catches each update within a few seconds.
2. **Check** that `routeHash` matches the one in `led_map.h`. On a mismatch, show the error pattern rather than wrong positions.
3. **Move trains between polls.** Each train’s displayed position starts at the last `distM` and advances by `speedMps` × (`ageS` + time since the response arrived), so it doesn’t lag by the age of the fix. The advance is capped at 150 m past the last fix. When a new fix arrives, ease toward it over about 1 s instead of jumping. This is a much simpler version of `useAnimatedVehicles.ts`.
   - **Hold suspect fixes.** Now and then a single GPS fix jumps 150 m or more and then returns. If a new fix is more than about 75 m backward against `dir`, hold the train where it is until a second, different fix confirms the move. The board polls faster than the feed updates, so the same fix arriving twice doesn’t count as confirmation. Tune the threshold, and any rule for forward jumps, in replay mode.
   - **Trust `dir`, not `bearing`.** Over three days of history (Dec 20–23, 2026), `direction_id` was wrong for 0.11% of fixes under way, nearly all beside a terminus. The feed’s bearing was wrong for 2.6%.
4. **Map** each position to an LED: pick the chain from `dir` (and from `path` inside the River Market loop), then binary-search that chain’s chainage table.
5. **Draw:**
   - Each train’s head LED at full colour.
   - The LED behind it at about 25% as a short tail.
   - One colour for both directions to start, since the row already shows direction. Direction and stop colours are settings, so you can try other colours later without reflashing.
   - Stop LEDs a dim warm white.
   - Everything else off.
6. **Limit power** with `FastLED.setMaxPowerInVoltsAndMilliamps(5, 2000)` and a global brightness of about 10–15%.

### States and settings

- **No Wi-Fi:** the two terminus stop LEDs pulse slowly in blue. **API error or route mismatch:** they pulse amber. **No vehicles for 10 minutes** (overnight): all LEDs off.
- Store the API URL, brightness, colours and a night-time cutoff in NVS (the ESP32’s flash key-value store), editable from the WiFiManager portal.

### Test modes

Build these into the firmware from day one. They are how you bring up the board.

- **Chain walk:** light LEDs one at a time in chain order. A break shows exactly where the chain stops.
- **Colour sweep:** all LEDs red, then green, then blue at 10%, to find dead colour channels.
- **Stop check:** light the track LED nearest each stop’s chainage. It should sit beside the printed stop marker.
- **Replay:** feed a recorded day of positions from your database through the same code, at 10× speed, to tune the animation without waiting for real trains.

## Milestones

Five milestones, each ending in a gate you check before spending money on the next. Week numbers assume part-time evenings and include JLCPCB build and shipping time.

**Every spend waits behind a gate**

| Milestone | Weeks | Work | Gate |
| --- | --- | --- | --- |
| M1 Prototype | 1–2 | Board API, strip firmware | Matches the website for 1 hour |
| M2 Coupon | 2–4 | Generator script, coupon look test | Colour, cutout and pitch chosen |
| M3 Design | 4–6 | KiCad layout, DRC, JLCPCB quote | DRC clean, placement preview checked |
| M4 Order | 6–8 | JLCPCB builds and ships (most of the cost) | – |
| M5 Bring-up | 8–10 | Test, frame, hang, 7-day soak | Every LED works, 7 days up |

### M1 · Endpoint and desk prototype (weeks 1–2)

- [ ] Add `/api/board/v1` and deploy it. No migration is needed.
- [ ] Buy an ESP32-S3-DevKitC-1 (its pin headers come fitted), a 1 m 60-LED WS2812B strip with a JST connector, an Adafruit Pixel Shifter (a solder-free level shifter) and a 5 V 4 A supply with a screw-terminal DC adapter. Everything connects with jumper wires and screw terminals.
- [ ] Write the firmware against a hand-made `led_map.h` that spreads one direction over the 60-LED strip.
- [ ] Build the chain walk, colour sweep and replay modes now.

**Gate:** the strip tracks live trains in step with streetcartracker.com for an hour.

### M2 · Generator and test coupon (weeks 2–4)

- [ ] Write the generator: LED positions, the 4 mm spacing rule, loop handling, `led_map.h`, SVG artwork.
- [ ] Have it also render a full-size PNG preview of the board, and print it on paper to judge scale and label sizes.
- [ ] Design a 50 × 50 mm coupon on the same 4-layer stack, holding:
  - Two LED footprints with the library cutout, at 4 mm and 5 mm pitch.
  - One footprint with the cutout 0.2 mm larger.
  - One LED inside an 8 mm window cleared on all four layers, to test halo glow.
  - Swatches: ENIG on mask openings, bare FR4, mask over copper versus over FR4, silkscreen text at three heights.
  - A test pad on each DOUT, and a 3-pin JST connector so the desk prototype can drive it.
- [ ] Order the coupon in purple with JLCPCB assembly (standard PCBA, bottom side, 5 boards with 2 assembled). Order a bare black coupon too, for the colour and text swatches only. Assembling the black one as well adds about $50.

**Gate:** choose the soldermask colour, cutout size, pitch and text height. The LEDs must read clearly from 3 m at 15% brightness or less, without visible bleed into the neighbouring LED at 5 mm.

### M3 · v1 board design (weeks 4–6)

- [ ] SKiDL netlist, then import it into a KiCad project. Run `place.py`, import the artwork, route, run DRC.
- [ ] Check clearances in the 3D viewer: DevKit on its headers, USB-C plug, the bulk capacitor, standoff height.
- [ ] Export with the JLCPCB plugin and get a quote.

**Gate:** DRC is clean, JLCPCB’s placement preview shows every LED and the 74AHCT125 the right way round, and the quote fits the budget.

### M4 · Order and wait (weeks 6–8)

- [ ] Order 5 boards, 2 assembled (bottom side, standard PCBA), including the through-hole headers and the JST and USB-C connectors.
- [ ] Meanwhile: buy the frame, M3 standoffs and a 5 V 3 A USB-C charger. Tune the animation with replay mode.

### M5 · Bring-up and hanging (weeks 8–10)

- [ ] Inspect under a loupe. Check with a meter that 5 V to GND is not a short.
- [ ] Power through a USB-C current meter with no DevKit fitted. Expect about 0.2 A at idle.
- [ ] Plug the DevKit into its headers, then run chain walk, colour sweep and stop check.
- [ ] Run all LEDs white at 10% and confirm the current stays under the 2 A cap.
- [ ] Run live for 24 hours alongside the website.
- [ ] Mount on standoffs in the frame and hang it.

**Gate (Phase 1 done):** every LED works, trains sit within one LED of their website position, and the board runs 7 days without a manual reset.

## Budget, risks and open questions

### Budget

The assembled v1 order is most of the cost, and shipping plus US import charges on it are the least predictable part. Get a real JLCPCB quote as soon as the board outline is fixed. Figures are estimates except where a source is linked.

| Item | Estimate (USD) | Basis |
| --- | --- | --- |
| v1 assembly, 2 boards | $95–115 | JLCPCB standard PCBA: $25.56 setup, $8.21 stencil, $1.53 per part type to load, $0.0016 per joint, plus about 380 LEDs at about $0.08 and a handling fee of up to $14.93 ([price list](https://jlcpcb.com/help/article/pcb-assembly-price)) |
| v1 bare boards, 5 × 4-layer 440 × 140 mm ENIG | $40–90 | Estimate; size and ENIG drive it |
| Shipping and import charges on the v1 order | $30–100+ | Varies with tariffs at the time; check at checkout |
| Test coupon: purple assembled (2 of 5), plus a bare black one | $70–110 with shipping | Assembly about $45–55 from JLCPCB’s listed setup, stencil and handling fees |
| ESP32-S3-DevKitC-1 | $15–20 | Estimate |
| Desk prototype: 1 m strip, Pixel Shifter, 5 V supply, jumper wires | $25–35 | Solder-free: [Adafruit Pixel Shifter](https://learn.adafruit.com/adafruit-pixel-shifter/overview) |
| USB-C charger, headers, standoffs, frame | $60–100 | Estimate |
| **Total** | **about $350–550** |  |

### Risks

| Risk | Effect | Mitigation |
| --- | --- | --- |
| SK6812MINI-E out of stock at JLCPCB when you order | v1 order blocked | Check stock at M3; pre-order parts into your JLCPCB parts library; fall back to front-mounted WS2812B-2020 |
| LED rotated wrong in assembly | Whole chain dead | Check JLCPCB’s placement preview; use the JLCPCB export plugin’s rotation fixes |
| LEDs crowd in the River Market loop and riverfront curves | Overlapping footprints | Generator enforces 4 mm spacing and loop handling, and reports each LED it moves |
| One dead LED | Rest of that chain dark | Three chains and test pads on DOUT to find it; swap in the second assembled board rather than reworking an LED |
| Board feels too dim or too bright | Poor look on the wall | Coupon test at M2; brightness setting in firmware |
| Swiftly rate limit | Live data for the whole site stops | The board calls only `/api/board/v1`; never put the Swiftly key on the device |
| Route geometry changes later | Trains drawn in wrong places | `routeHash` check; regenerate `led_map.h` |

### Open questions

- KiCad isn’t installed yet. Install it before M2, and choose 9 or 10 then: the placement script and SKiDL export target one of them.
- Orientation is settled: north-up portrait, 440 mm tall.
- **Leaning toward even spacing, with no separate stop LEDs.** Every LED in a row sits at the same pitch, and each stop is the nearest regular LED, shown brighter or in a slightly different colour. This drops the 20 extra LEDs and the third chain. It also avoids a conflict: a stop LED midway between rows 6 mm apart can’t keep the 4.0 mm minimum spacing. The trade-off is that a stop’s light can sit up to 2.5 mm from its true position. Decide from the M2 mockup, before ordering the coupon, then update the layout sections here and in `design-constraints.md`.
- If separate stop LEDs stay, fit all 20 now? They cost about $2 per board and avoid a respin when you add arrival animations in Phase 2.
- Purple to match the streetcars, or black? Decided by the coupon.
- Where will it hang, and is there an outlet within reach of a USB-C cable?

## References and further reading

Prices, stock and fab limits were checked in December 2026 and change often.

**Similar projects**

- [TrainTrackr NYC board specs](https://www.traintrackr.co.uk/product/mta3): ESP32, 599 single-colour 0805 LEDs on driver chips, 500 mA at 5 V.
- [Sydney Rail Network Live Map (element14)](https://community.element14.com/challenges-projects/project14/spring-clean/b/spring-clean-projects-2026/posts/sydney-rail-network-live-map?pifragment-7298=1): a 30 × 30 cm PCB with an ESP32 and 291 WS2812B-2020 LEDs, fed from GTFS.
- [CharlieBoard (Hackster)](https://www.hackster.io/news/using-a-custom-pcb-as-a-live-transit-display-83bf1440e22f): Boston Red Line map with WS2812B LEDs on a custom PCB.
- [PCB metro maps (Hackaday)](https://hackaday.com/2021/09/19/pcb-metro-maps-are-a-gorgeous-labor-of-love): a two-board build with an MDF baffle between the art board and the LED board.

**LEDs, power and level shifting**

- [SK6812MINI-E datasheet](https://akizukidenshi.com/goodsaffix/sk6812mini-e.pdf)
- [SK6812MINI-E at JLCPCB (C5149201)](https://jlcpcb.com/partdetail/OPSCOOptoelectronics-SK6812MINIE/C5149201)
- [Adafruit reverse-mount NeoPixels, product 4960](https://www.adafruit.com/products/4960)
- [Adafruit NeoPixel Überguide: best practices](https://learn.adafruit.com/adafruit-neopixel-uberguide/best-practices) and [powering NeoPixels](https://learn.adafruit.com/adafruit-neopixel-uberguide/power?view=all)
- [Level shifting 3.3 V microcontrollers and NeoPixels](https://learn.adafruit.com/neopixel-levelshifter/shifting-levels)

**Controller and firmware**

- [ESP32-S3-DevKitC-1 user guide](https://docs.espressif.com/projects/esp-dev-kits/en/latest/esp32s3/esp32-s3-devkitc-1/user_guide.html)
- [ESP32-S3 DevKitC-1 pinout notes (DeepBlue)](https://deepbluembedded.com/esp32-s3-pinout-devkitc-1-datasheet-schematic/)
- [FastLED](https://github.com/FastLED/FastLED)

**PCB design and artwork**

- [SKiDL](https://pypi.org/project/skidl/): circuits as Python, with KiCad netlist output
- [KiCad 9 pcbnew Python API](https://docs.kicad.org/doxygen-python-9.0/namespaces.html) and [kicad-python (IPC API)](https://github.com/f4ah6o/kicad-python)
- [SK6812MINI-E footprint submitted to KiCad’s library](https://gitlab.com/kicad/libraries/kicad-footprints/-/merge_requests/3331)
- [KiCad: creating PCB art and badges (element14)](https://community.element14.com/members-area/b/blog/posts/kicad-6---creating-pcb-art-and-badges)
- [Advanced PCB graphics with KiCad and Inkscape (Hackaday)](https://hackaday.com/2022/01/08/advanced-pcb-graphics-with-kicad-6-and-inkscape)
- [The way of the PCB artist (Hackaday)](https://hackaday.com/2020/01/13/the-way-of-the-pcb-artist-how-to-make-truly-beautiful-circuit-boards)
- [How not to light-pipe through FR4 (Hackaday)](https://hackaday.com/2019/08/19/fail-of-the-week-how-not-to-light-pipe)
- [OpenStreetMap copyright and attribution](https://www.openstreetmap.org/copyright)

**Fabrication at JLCPCB**

- [PCB assembly capabilities](https://jlcpcb.com/capabilities/pcb-assembly-capabilities)
- [PCB assembly price list](https://jlcpcb.com/help/article/pcb-assembly-price)
- [PCB capabilities](https://jlcpcb.com/capabilities/pcb-capabilities)
- [Soldermask colours](https://jlcpcb.com/blog/pcb-solder-mask-colors-performance)
- [kicad-jlcpcb-tools guide](https://zudopd.netlify.app/pj/zudo-pd/docs/how-to/kicad-jlcpcb-tools) and [Fabrication Toolkit](https://github.com/bennymeg/Fabrication-Toolkit)
