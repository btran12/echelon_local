# Echelon Local BLE + Telemetry (Python)

A local-first reference implementation for connecting to an Echelon bike over BLE,
observing notifications, attempting the publicly documented QZ direct challenge-response
flow, and publishing normalized telemetry to a browser dashboard.

The dashboard also keeps a local workout journal: rides you start are recorded,
saved to SQLite, and charted across days with daily goals and trends. A built-in
Three.js arcade page, **Echelon Rush**, turns live cadence and resistance into a 3D
coast-road game while recording the ride like any other workout.

## Important compatibility notes

- This is a best-effort reference client, not a guarantee for every Echelon model/firmware.
- It uses the QZ GATT UUIDs and the direct challenge-response routine currently present in
  QZ's public source. Newer firmware has also been reported to use an app/server-mediated
  startup authorization flow. If the direct handshake fails, this project will not emulate
  Echelon's servers or extract rotating credentials; use the official app/QZ's supported
  bridge workflow instead.
- QZ source references:
  - https://github.com/cagnulein/qdomyos-zwift/blob/master/src/devices/echelonconnectsport/echelonconnectsport.cpp
  - https://raw.githubusercontent.com/cagnulein/qdomyos-zwift/master/src/devices/echelonconnectsport/echelonunlock.cpp
- QZ's unlock source attributes discovery/documentation of the challenge-response algorithm
  to Christian Emerson (@christianbemerson). Preserve that attribution if reusing/redistributing
  the protocol codec. Review the upstream license and any applicable legal restrictions.
- Only use on a bike you own or are authorized to operate. This app only listens for telemetry
  and sends the QZ-documented initialization/unlock frames; it does not send resistance changes.

## Requirements

- Python 3.11+
- Bluetooth Low Energy adapter and OS Bluetooth enabled
- Windows 10/11, Linux, or macOS. BLE permissions/driver setup vary by OS.
- Keep the official Echelon app disconnected while testing to avoid BLE connection conflicts.

## Install / run (Windows PowerShell)

```powershell
cd echelon_local
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
python app.py
```

Open http://127.0.0.1:8000 in your browser.

## Install / run (Linux/macOS)

```bash
cd echelon_local
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
python app.py
```

Open http://127.0.0.1:8000.

## Use

1. Power the bike on.
2. Open the dashboard. If no bike is connected, a **Connect your bike** prompt opens on its
   own — click **Scan for bikes**, pick your bike from the list, then **Connect**. **Not now**
   dismisses it, and Settings has the same controls at any time.
3. Select the device whose name matches your bike, normally beginning with `ECH`.
4. Review the connection log in Settings. If the 0xF0 0xE0 challenge is seen, the client
   attempts the QZ direct response and sends the activation command 500 ms later.
5. A connection is not considered successful merely because BLE connects. Wait for valid
   post-unlock packets and compare displayed cadence/resistance/distance with the bike.

The client also sends QZ's `F0 A0` poll every 2 seconds, which keeps the bike from dropping
an otherwise idle BLE connection.

## Access from another device on your LAN

By default the server binds to `127.0.0.1`, which only this computer can reach. To view the
dashboard from a phone, tablet, or another PC on the same Wi-Fi/LAN, bind to all interfaces:

```powershell
$env:ECHELON_HOST = "0.0.0.0"
python app.py
```

Linux/macOS:

```bash
ECHELON_HOST=0.0.0.0 python app.py
```

Find this machine's LAN IPv4 address:

```powershell
ipconfig
```

Look for the **IPv4 Address** of your active adapter (for example `192.168.1.42`), then open
this on the other device:

```text
http://192.168.1.42:8000
```

Notes:

- Both devices must be on the same network. Guest Wi-Fi or router "AP isolation" can block
  device-to-device traffic.
- Windows may prompt to allow Python through the firewall. Allow it on **Private networks**
  only. If needed:
  ```powershell
  New-NetFirewallRule -DisplayName "Echelon Local" -Direction Inbound -Protocol TCP -LocalPort 8000 -Action Allow -Profile Private
  ```
- Change the port with `ECHELON_PORT=8080`.
- The BLE connection still runs on the machine with the Bluetooth adapter. Other devices are
  only viewing/controlling that dashboard.

### PIN protection

When you bind to a non-loopback address, the dashboard automatically enables a PIN gate. On
the first LAN start it generates a six-digit PIN, prints it in the terminal, and saves it to
`data/access_pin.txt`:

```text
Generated access PIN: 482913
PIN saved to ...\data\access_pin.txt
```

Open the dashboard, enter that PIN, and you are signed in for 30 days on that browser. The
**Lock** button in the dashboard header clears the session immediately.

Choose your own PIN instead (letters and digits are fine):

```powershell
$env:ECHELON_HOST = "0.0.0.0"
$env:ECHELON_PIN = "my-ride-pin"
python app.py
```

Other details:

- `ECHELON_PIN` enables the gate even on `127.0.0.1`. Use `ECHELON_AUTH=1` to force it on
  without setting a PIN; the PIN is then generated in `data/access_pin.txt`.
- The automatic LAN detection reads `ECHELON_HOST`. If you launch with
  `uvicorn app:app --host 0.0.0.0` instead of `python app.py`, set `ECHELON_AUTH=1` (or
  `ECHELON_PIN`) so the gate is enabled.
- Sessions use an HMAC-signed, `HttpOnly`, `SameSite=Lax` cookie. The signing secret lives in
  memory, so restarting the server signs everyone out. The PIN itself is unchanged.
- Five failed attempts from one address are rate-limited for five minutes.
- `/health`, `/login`, `/logout`, and `/static/*` stay public; the dashboard, API, and
  WebSocket require the session cookie.
- This is a convenience gate for a trusted home network, not internet-grade authentication.
  Do not port-forward the server. Delete `data/access_pin.txt` to generate a new PIN.
- The PIN and session cookie travel over plain HTTP on your LAN, so use this only on a
  trusted network. Put the app behind HTTPS in front of a reverse proxy if you need encryption.

## Dashboard and workout history

The browser dashboard has six views:

- **Live** — just the live metrics (cadence, resistance, estimated speed, distance, elapsed
  time, estimated power) and the session chart. The tracking badge and Start/Stop workout
  button sit in the metrics card header.
- **Ride** — a metrics-only screen for the bike: elapsed timer, a power gauge that fills from
  0 to 400 W, cadence, resistance, speed, and distance below it, and a small live speed
  chart at the bottom (rolling window of recent samples). It replaces the rest of the
  dashboard while open, so nothing but numbers is on screen. The timer and distance follow
  the tracked workout, so they stop when you stop recording rather than showing the bike's
  own session counter.
- **Game** — **Echelon Rush**, a procedural Three.js night-coast road ride.
  Your cadence sets your speed, resistance plus cadence charges **Surge**, and
  auto-steer picks lanes to collect energy cores and dodge barriers (no bike
  steering needed). Runs last 60, 90 or 120 seconds and start/stop workout
  recording automatically. See [Echelon Rush](#echelon-rush).
- **Train** — interval plans with spoken resistance/cadence coaching. See
  [Workout trainer](#workout-trainer).
- **Trends** — the daily goal ring and today's totals, then minutes, distance, or average
  cadence per day over 7/14/30/90 days, plus weekly totals, current streak, all-time
  distance, and best ride.
- **Workouts** — every saved session with duration, distance, cadence, resistance, and a
  per-workout chart. Rows can be deleted, and all summaries export to CSV.

Bike connection controls and the BLE connection log live in **Settings** (gear icon on
desktop, the last item in the bottom bar on phones), next to the display preferences and, in
the hosted build, the API credentials.

A daily minutes goal (stored in the browser) drives the progress ring. The goal is a
display preference only; it is not written to the database.

### Settings

Open **Settings** (gear icon in the header) to change, per browser:

- **Bike** — connection status, Scan, device picker, Connect/Disconnect, and the BLE
  connection log. The same controls appear in the **Connect your bike** prompt that opens on
  launch whenever no bike is connected.
- **Distance units** — Miles (default, with mph) or Kilometres.
- **Theme** — white (default) or dark. Both are flat, gradient-free themes.

The same dialog holds the API URL when the hosted build needs it.

On phones and touch-first tablets the views become separate pages navigated from a floating,
glass-style bar at the bottom. Live, Ride, Game, Train, Trends, and Workouts each deep-link by
hash (`#live`, `#ride`, `#game`, `#train`, `#trends`, `#history`), and on wider screens the
dashboard keeps the single scrolling layout with the top navigation.

The mobile layout triggers on `(max-width: 880px)` **or** on `(pointer: coarse) and
(hover: none)`, so a tablet in landscape — 1024×768 is wider than the breakpoint — still gets
the bottom bar and no header instead of the desktop chrome. Devices with a real pointing
device, including touch laptops with a trackpad, keep the desktop layout.

Phones have **no header**: it costs vertical space and duplicates what the bottom bar does,
so the bar carries **Settings** alongside the six views. The page uses
`env(safe-area-inset-*)` at the top and bottom so it still sits correctly in a standalone app
window or under a notch.

### Install as an app (PWA)

Every build ships a web app manifest and a service worker, so the dashboard installs and runs
standalone:

- **Chrome/Edge (Android and desktop)** — the install icon in the address bar, or
  **Install app** from the browser menu.
- **iOS Safari** — Share → **Add to Home Screen** (uses `icons/apple-touch-icon.png`).
- **Local `python app.py`** — also installable: `/manifest.webmanifest`, `/sw.js` and
  `/icons/*` are served at the root specifically so the app gets site scope rather than
  `/static/` scope.

The offline behaviour is deliberately thin. The service worker caches the page shell so an
installed app opens and can say it is offline, but every request is **network-first** and
`/api/*`, `/ws/*`, `/status`, `/events`, non-GET and cross-origin requests are never touched.
Live data and bike telemetry are never served from a cache, and a deploy can never leave you
running a stale `app.js`. Redirects are not cached either, so the PIN gate's login page can
never be stored under the dashboard URL.

History is stored in kilometres, so switching units never rewrites data; only the display
changes. CSV export keeps `distance_km` and `avg_speed` (km/h) columns.

### How recording works

- Nothing is recorded until you press **Start workout** (or a trainer plan or game run
  starts one). Telemetry that arrives while no session is active is shown but not saved, so
  the app never invents a ride you did not ask for. Ending a game run early, or navigating
  away from the Game page while it is running, stops the game and saves its workout.
- One sample is stored every 5 seconds. The workout row is checkpointed every 30 seconds
  so a crash loses at most half a minute of samples.
- A workout is saved when you press **Stop workout**, disconnect, or shut the server down.
  Sessions with under 10 seconds and fewer than 2 samples are discarded as noise.
- Bike elapsed time is used for duration when available, with wall-clock time as fallback.
  Distance is the delta of the bike's session distance, so a stale value from a previous
  ride does not inflate a new workout.
- The Live page only shows the tracked session's elapsed time and distance. The bike keeps
  its own counters running after a stop, so those are never used as a display fallback.
- The last bike you connected is remembered and reconnected automatically when the browser
  still has access to it.

History lives in `data/echelon.db` (SQLite, created on first run). Override the location
with the `ECHELON_DB` environment variable, for example:

```powershell
$env:ECHELON_DB = "D:\ride-data\echelon.db"
python app.py
```

Back up or move the dashboard by copying that one file. The `data/` directory is ignored
by Git. Dates are grouped by the local date of the server machine, so run the server in
your own timezone.

### History API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/stats?days=30` | Daily aggregates, totals, streak, and personal bests |
| GET | `/api/workouts?limit=100` | Saved workouts, newest first |
| GET | `/api/workouts/{id}` | One workout with its 5-second samples |
| DELETE | `/api/workouts/{id}` | Delete a saved workout (active workout is protected) |
| GET | `/api/workout/active` | Active workout with in-memory samples |
| POST | `/api/workout/start` | Start a manual workout |
| POST | `/api/workout/stop` | Stop and save the active workout |
| GET | `/api/export.csv` | All workout summaries as CSV |

The dashboard can deep-link directly to a session, e.g.
`http://127.0.0.1:8000/?workout=12`.

## Echelon Rush

The **Game** tab (`#game`) is a 3D arcade ride down a neon night coast, built with a
vendored copy of [Three.js](https://threejs.org/) (`r160`, ES module). It works in every
build — `python app.py`, the browser/Web Bluetooth build and the AWS build — without any
CDN, model, texture or audio downloads: the road, sea, sky, rider, bike, cores and barriers
are generated in code.

- **Your pedals are the throttle** — live cadence sets the target speed (`0.16` world
  units/s per rpm), eased so the rider accelerates and coasts naturally. Resistance does not
  change the bike; it feeds the Surge meter, which charges faster at higher resistance and
  cadence. The game never sends resistance commands to the bike.
- **Auto-steer** — indoor bikes have no steering sensor, so the game steers for you: it
  pulls out of the lane with the nearest barrier and drifts toward the closest reachable
  **energy core**, collecting them for points and building a combo. Every four cores in a row
  raises the multiplier up to ×5, and a barrier hit resets the chain. Distance also adds to
  the score. During Surge the auto-pilot stops dodging and steers through barriers to smash
  them. On a keyboard or touch screen you can still nudge lanes with `←` / `→`, `A` / `D`,
  swipe left/right, or the on-screen arrows; safety always wins on the next frame.
- **Dodge barriers** — you have three lives. A barrier hit costs one, slows you briefly and
  gives a short mercy window; losing all three ends the run. Every spawn row leaves at least
  one lane open.
- **Surge** — at full charge (higher resistance and a brisk cadence fill it fastest), Surge
  triggers automatically for six seconds: double points, a barrier-smashing shield and a
  little extra speed.
- **Run lengths and recording** — choose 60, 90 or 120 seconds. Starting a run calls the
  same workout recorder as the Live page's **Start workout** button, and finishing, wiping
  out or ending early saves the ride to history and trends. Leaving the Game page mid-run
  also ends the game and stops recording. The selected length, sound preference and personal
  best score are stored in this browser only.
- **Requirements** — a browser with WebGL and a connected bike. Without WebGL the page shows
  a short explanation instead of the 3D view; without a bike the start button waits for a
  connection. A trainer plan and a game run cannot record at the same time.

The rules live in the pure, Node-testable `static/game-engine.js`; `static/game-world.js`
owns the Three.js scene and `static/game.js` wires the HUD, sound, input and workout
recording. `tests/test_game.py` runs `tests/game_checks.js` against the engine.

## Workout trainer

The **Train** tab (`#train`) builds an interval plan from a goal and a length, then coaches
you through it: what resistance to hold, what cadence to keep, and when to recover. It
works in every build — the browser/Web Bluetooth build, the AWS build, and `python app.py`.

- **Goals** — Endurance (long steady blocks), HIIT (short hard efforts), Tempo (sustained
  hard-but-controlled), Climb (big resistance, low cadence) and Recovery (gentle spinning).
- **Lengths** — 10, 15, 20, 30, 45 or 60 minutes.
- **Difficulty** — five levels that shift every target by ±2 resistance and ±3 rpm per step
  (level 3 is the baseline). Chosen before the plan, and **Harder / Easier work mid-ride**:
  the session is rebuilt at the new level from that moment on, cues included.
- **Framing** — every plan opens with a warm-up and closes with a cool-down, and the work
  blocks alternate with rest blocks sized to the goal (30 s/45 s for HIIT, 5 min/1 min for
  endurance). The last block is trimmed so the plan lands exactly on the length you picked.
- **Targets** — the live card shows the target resistance and cadence for the current block
  next to what the bike is actually reporting, coloured green when you are on target and
  amber when you drift. While you are under a target the card gets a small pumping arrow;
  stay under for more than ~12 seconds and the trainer says something about it. It also
  shows the time left in the block, what is coming next, and a plan map.
- **Chart** — cadence and speed are drawn as two moving lines on one shared scale, the same
  kind of sparkline the Ride screen uses, with a dashed line at the current cadence target.
- **Controls** — Pause, Skip block, Easier, Harder, End plan. Starting a plan also starts
  workout recording, so the session lands in your history and trends like any other ride.
- **Summary** — when a plan finishes (or you end it early) the trainer shows the session
  statistics: time, distance, average and max cadence, average resistance, and the share of
  the session you spent on target. **Ride it again** starts the same plan; **Change plan**
  goes back to the chooser.
- **Voice** — the targets at each block change, encouragement through the block, and a full
  **ten-to-one countdown** into every change. A short two-note chime marks the start and end of
  every block on the plan map, so a block change is audible even before the first word.

### Voice

Speech uses [Kokoro TTS](https://github.com/hexgrad/kokoro) (`kokoro-js`) running locally in
a **Web Worker**. The model is ~80 MB of ONNX plus the WASM runtime, which is heavy enough to
freeze the page if it runs on the main thread — so it never does. The download starts when you
start your first plan and the interface stays responsive while it loads; until it is ready,
cues use the built-in `speechSynthesis` voice. The label in the header shows which is active
(`loading…`, `Kokoro`, `browser speech`).

Cue phrases come from rotating pools (24 encouragement lines, 10 rest lines, and separate
under-target lines for cadence, resistance, both, and rest blocks) so a long plan does not
repeat itself. Each line is synthesised once and replayed from memory for the rest of the
session. If the worker cannot start at all — old browser, blocked CDN — the
trainer falls back to `speechSynthesis` permanently. **Mute** silences both; the choice is
remembered per browser.

Speaking stays in step with the plan:

- Lines wait in a queue and play **one at a time, in plan order**, instead of each new cue
  cutting the previous one short.
- Lateness is measured from the **plan second a line belongs to**, not from when the queue
  picked it up, so a stalled tab cannot replay a burst of old cues behind the block on screen.
  A block's targets also cut off whatever the previous block was still saying.
- A line that cannot start inside its own budget is **dropped rather than played late** —
  countdown numbers get ~0.9 s, encouragement ~4.5 s, and a block's targets ~6 s. A number
  read at the wrong second is worse than hearing nothing and watching the clock.
- Countdown numerals are read a little **faster** (`playbackRate` 1.15, browser speech 1.25)
  so all ten fit inside their ten seconds, and a number always interrupts a sentence.
- Every block target and countdown numeral is synthesised **up front**, and the next two
  minutes of chatter are kept warm, so playback hits the cache instead of waiting on the
  model mid-block. An uncached target falls back to the instant browser voice rather than
  arriving seconds late.

### What the trainer does not do

It coaches, it does not control the bike. The dashboard never sends resistance commands (see
the compatibility notes at the top), so you set the level yourself — on the bike, in the
official app, or through QZ — while the trainer tells you where it should be.

## Metrics / parser limitations

The parser only exposes fields directly supported by the public QZ packet parsing:
- 13-byte frame: elapsed minutes/seconds from bytes 3-4, distance from bytes 7-8 / 100,
  cadence from byte 10.
- 5-byte F0 D2 frame: resistance from byte 3.

Speed is an estimate from cadence using the relationship QZ uses for its non-power-based
speed mode (0.375 km/h per rpm). The stream carries only what the bike reports, so the
browser derives speed and power itself.

Power is an estimate, not a measurement. The bike never reports watts, so the dashboard
derives them from the cadence and resistance it does stream, using the empirical model in
`power.py`:

```python
magnetic   = 0.0022 * e^(0.115 * resistance) * cadence^1.85
drivetrain = 0.25 * cadence
watts      = (magnetic + drivetrain) * gain          # gain defaults to 1.0
```

`calculate_echelon_watts(cadence, resistance, gain=1.0, match_official_app=False)` clamps
resistance to 1-32, returns 0 W at zero cadence, and can scale by `gain` for a bike that
feels stiffer or looser than average. `match_official_app=True` applies another 1.2x to
line up with the more generous official Echelon Fit app readings. `power.py` is the
reference implementation; `static/app.js` carries the same formula and computes watts in
the browser from the raw telemetry. Treat the number as comparative effort, not as a
calibrated power meter.

## Run on AWS (hosted dashboard + BLE agent)

AWS compute does not provide a Bluetooth radio, so the machine near the bike holds the
BLE link while everything else lives in AWS:

- **AWS** — API Gateway + Lambda + DynamoDB keep workout history, live state, and commands.
- **GitHub Pages** — the dashboard, served statically, talks to that API.
- **`aws_agent.py`** — runs on the machine with the Bluetooth adapter, drives the bike,
  and records every ride locally before uploading it.

Deploy the service:

```powershell
aws cloudformation deploy --template-file cloudformation/echelon-aws.yaml `
  --stack-name echelon-ride `
  --parameter-overrides "TableName=echelon-state" `
  --capabilities CAPABILITY_IAM --region us-east-1
```

Host the dashboard by pushing this repository to GitHub. The **Publish dashboard to
production branch** workflow builds the site and force-pushes it to a `production`
branch; set **Settings → Pages → Source** to **Deploy from a branch**, choose
**`production`** and **`/ (root)`**, then open `https://YOUR_USER.github.io/YOUR_REPO/aws/`.

The API URL is baked into the build; if it changes, set it once in Settings.

Run the agent on the machine with Bluetooth:

```powershell
$env:ECHELON_API_URL = "https://YOUR_API_ID.execute-api.REGION.amazonaws.com"
python aws_agent.py
```

The agent keeps a local SQLite copy of every ride, so a network outage never loses a
workout. It also holds the only BLE connection: the dashboard queues scan/connect/workout
commands in DynamoDB and the agent executes them about a second later.

See `cloudformation/README.md` for the full deploy steps, API reference, CORS lockdown,
and data model.

The published site root is the Web Bluetooth build described below; this AWS variant lives
at `https://YOUR_USER.github.io/YOUR_REPO/aws/`.

## Run in the browser (Web Bluetooth, no agent)

The Web Bluetooth build is the **default page** of the published site. It runs the bike
connection inside the browser, so nothing else has to be running: no Python process, no
AWS agent, no machine next to the bike beyond the phone or laptop you are holding.

The dashboard is unchanged — `web/webbt-protocol.js` is a port of `protocol.py` and
`web/webbt-store.js` is a port of `storage.py`, and `web/webbt.js` implements the same
`/status`, `/scan`, `/connect`, `/api/*` and `/ws/telemetry` surface as `app.py`, so
`static/app.js` runs as-is.

The handshake follows QZ's *timing*, not just its frames: writes go out with response, the
init sequence waits up to 300 ms for the bike to answer before sending the next frame, and a
direct unlock that produces no post-unlock traffic within 2.5 s is abandoned so the next
challenge can be answered. Chrome resolves a write-without-response as soon as it queues the
packet, so a fixed delay is not a reliable pace — a bike that is still locked only streams
the `F0 D2` resistance frame. Every write is also serialised through one queue: Chrome
rejects a second operation with `GATT operation already in progress` instead of waiting, and
the init loop, the unlock response and the 2 s keepalive all write on their own schedule.

### Use it

Open the site in a supported browser:

```text
https://YOUR_USER.github.io/YOUR_REPO/
```

Windows/macOS/Linux with a Bluetooth adapter:

```powershell
python web/build.py
python -m http.server 8080 --directory web/dist
```

Then open http://localhost:8080. `localhost` counts as a secure context, so Web
Bluetooth is allowed there without HTTPS.

On an Android phone, either load the GitHub Pages URL, or test against the desktop
build without deploying:

```powershell
adb reverse tcp:8080 tcp:8080
```

and open `http://localhost:8080` on the phone.

Open the page and the **Connect your bike** prompt appears if nothing is connected: **Scan for
bikes** opens the browser's Bluetooth picker, already filtered to Echelon devices — names
starting with `ECH`, or anything advertising the bike's `0bf669f0-…` service. Choose your bike,
then **Connect** (or let the page reconnect to the bike you used last and the prompt closes
itself). From there the flow
is identical: init frames, the `F0 E0` challenge and response, activation, the 2-second
keepalive, and workout recording once you press **Start workout**.

### Limits you cannot code around

- **Browser support.** Web Bluetooth exists in Chrome and Edge on Android and desktops.
  It is not implemented in Firefox, Samsung Internet, or *any* iOS browser (Safari,
  Chrome and Edge on iOS are all WebKit). An iPhone can only use the agent builds.
- **The tab must stay open and awake.** There is no background BLE. Locking the screen
  or switching tabs gets the keepalive poll throttled and the bike drops the link, so
  keep this tab in the foreground for the ride. The dashboard logs a warning whenever
  the page is hidden mid-ride.
- **The browser picker replaces the scan.** Web Bluetooth exposes no RSSI or
  nearby-device list, so the device `<select>` is filled with the one device you chose.
  The picker itself is filtered to `ECH…` names and the Echelon advertised service, so
  headphones and watches no longer show up. If it lists nothing, wake the bike (a turn of
  the pedals) and scan again.
  Chrome remembers the permission and the previous device, so a later **Connect** does
  not need the picker again.
- **History lives in this browser.** Workouts are stored in IndexedDB (`echelon-webbt`)
  rather than `data/echelon.db`, so they are per-browser and per-device. Clearing site
  data deletes them. The Trends, Workouts and CSV export views work exactly as in the
  other builds, but they read that local database.
- **One BLE client at a time.** Close the official Echelon app, and do not run the
  Python agent against the same bike simultaneously.

### Keeping the ports honest

`web/webbt-protocol.js` and `web/webbt-store.js` are maintained by hand alongside
`protocol.py` and `storage.py`, so a silent divergence would be easy. Two tests keep
them in step — both skip when Node.js is missing:

- `tests/test_webbt_parity.py` drives both implementations with the same challenges,
  frames and telemetry and compares bytes, the recorded workout summary, stats, the
  workout list and the CSV export.
- `tests/test_webbt_transport.py` loads `web/webbt.js` with a fake GATT peripheral and
  asserts the handshake, telemetry decoding, the fetch shim and the WebSocket shim.

## Security

The local API binds to `127.0.0.1` by default. When bound to `0.0.0.0` it requires the PIN
session described above, but that is still a simple shared-secret gate: use it only on a
trusted network, restrict the firewall to the private profile, and never port-forward it to
the internet. BLE logs can contain device identifiers; redact them before sharing.
`data/echelon.db` contains your ride history and timestamps, and `data/access_pin.txt` holds
the current PIN — treat both as personal data when backing up or sharing the project folder.

The AWS stack has no API key: routes are public to anyone who knows the API URL, and the
Lambda writes ride history and queues commands without an authorizer. CORS restricts which
browser origins can call it, but CORS is not authentication. Treat the URL as private, keep
`AllowedOrigins` narrow (your Pages origin, not `*`), and add Cognito or an IAM authorizer
before using this beyond a personal setup.

## Troubleshooting

- No devices found: confirm Bluetooth is enabled, power-cycle the bike, check OS BLE
  permissions, and close other apps connected to the bike.
- Service/characteristic UUIDs missing: your model may use a different protocol; do not
  guess UUIDs. Capture a service listing and adapt the protocol configuration.
- Challenge response seen but no telemetry: updated firmware may require a different startup
  path. Stop repeated attempts; try the official Echelon app and a current supported QZ release.
- **Resistance moves but cadence, speed and distance stay empty (browser build).** The bike is
  answering the init sequence but the direct unlock did not take, so it only streams the
  `F0 D2` resistance frame. Open **Settings → Connection log** and read the handshake:
  - A `F0 E0` frame must appear. If it never does, the bike never offered a challenge — close
    the official Echelon app, power-cycle the bike, and reconnect.
  - After the activation you should see `F0 A5 01 0E A4` and then 13-byte `F0 D1` frames.
    The client logs `Echelon direct unlock confirmed by post-unlock traffic.` when that
    happens, and `No post-unlock traffic within 2.5 s…` when it does not.
  - Every notification line states its length, e.g. `BLE notification (13 bytes): f0 d1 …`.
    Only the 13-byte `F0 D1` frame carries cadence, resistance, distance and elapsed time;
    short `F0 D2`/`F0 D1` frames are status or resistance only and are ignored by design.
  - The client writes with response and paces the init sequence on the bike's notifications
    like QZ does. If the log shows `Using BLE writes without response`, the characteristic
    cannot confirm writes and timing is less reliable.
  - Keep the tab in the foreground: a backgrounded tab gets throttled and stalls the 2 s poll.
- Windows BLE issues: run the terminal normally first; ensure Windows Bluetooth is enabled
  and the adapter supports BLE. Do not run multiple BLE clients simultaneously.
