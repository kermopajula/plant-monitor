# 🪴 Plant Monitor

A self-hosted monitor for Xiaomi **Mi Flora (HHCCJCY01)** plant sensors, running on a Raspberry Pi with its
built-in Bluetooth. No Home Assistant, no cloud. It has two parts:

- **Collector**: finds the sensors and listens to the moisture, fertility (conductivity), light and temperature
  they broadcast, on an interval (20 minutes by default). About once a day it connects to each sensor to read its
  battery level.
- **Dashboard**: a phone-friendly web page with one card per plant. Each card shows current values against the
  plant's ideal ranges, a status, battery, firmware and 7/30-day charts. There are also setup pages and optional
  alerts.

```
            BLE broadcasts, via BlueZ              SQLite (WAL)                 HTTP :3000
Mi Flora ─────────────────────▶ plant-collector ───────────────▶ plants.db ◀──────────── plant-web ◀── phone
                                 (PM2 process)                               (PM2 process: dashboard,
                                                                              setup, API, alerts)
```

## Contents

- [Hardware & OS prerequisites](#hardware--os-prerequisites)
- [Install](#install)
- [Sharing the Bluetooth adapter](#sharing-the-bluetooth-adapter)
- [Configuration (.env)](#configuration-env)
- [Open Plant Book API key](#open-plant-book-api-key)
- [Run with PM2](#run-with-pm2)
- [Using it](#using-it)
- [Sensor firmware](#sensor-firmware)
- [How readings are collected](#how-readings-are-collected)
- [Alerts](#alerts)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Library choices](#library-choices)

## Hardware & OS prerequisites

- A Raspberry Pi with built-in Bluetooth (Pi 3/4/5, Zero W/2 W) running Raspberry Pi OS.
- One or more Mi Flora sensors in Bluetooth range (one room is fine; walls and distance shorten the range).
- **Node.js 22 LTS or newer.** Check with `node -v`. The SQLite driver needs Node 22 or newer.
- BlueZ (part of Raspberry Pi OS) and build tools. The SQLite library is a native module. A prebuilt binary
  usually exists; when it doesn't, the build tools let it compile:

```bash
sudo apt update
sudo apt install -y bluetooth bluez dbus build-essential python3
```

## Install

**One command.** Log in to the Pi as your normal user (not root) and run:

```bash
git clone https://github.com/kermopajula/plant-monitor.git ~/plant-monitor
cd ~/plant-monitor
./scripts/install.sh
```

The script takes a few minutes the first time, mostly for the SQLite module. It does
everything in the sections below for you:

1. Installs the system packages (BlueZ, build tools).
2. Checks for Node.js 22+. If it is missing or older, it offers to install Node 22 LTS. It installs PM2 if needed.
3. Unblocks and switches on the Bluetooth adapter.
4. Installs the dependencies, builds the app and runs the unit tests.
5. Creates `.env` (only readable by you) and asks for your Open Plant Book key. It can also set up phone alerts
   with a private ntfy topic.
6. Starts both processes with PM2 and enables start at boot (`pm2 startup` + `pm2 save`).
7. Checks that the dashboard answers and the collector can use Bluetooth, then prints the dashboard address.

**Run it again any time.** It is safe to re-run: finished steps are skipped, and your `.env` is kept. Re-run it
after `git pull` (to update), after a Node upgrade (to rebuild the SQLite module), or when something is
not working: the checks at the end tell you what is wrong. A re-run takes about 15 seconds when nothing changed.

Options: `--yes` asks no questions (for scripted installs), `--skip-tests` skips the unit tests, `--help`.

The script supports Raspberry Pi OS (and other Debian-based systems with `apt`). Two cases need a manual step,
and the script stops with instructions:
- If Node comes from **nvm**, update it with nvm (`nvm install 22`).
- **Pi 1 and Pi Zero/Zero W (ARMv6)** need an unofficial Node build.

### Manual install

If you prefer to do it by hand, these are the steps the script performs:

```bash
sudo apt install -y bluetooth bluez dbus build-essential python3
npm ci
npm run build
npm test                 # optional, needs dbus-daemon
cp .env.example .env && chmod 600 .env
nano .env                # at least set PLANTBOOK_API_KEY, see below
pm2 start ecosystem.config.js
pm2 startup              # run the command it prints
pm2 save
```

The sections below explain each part.

## Sharing the Bluetooth adapter

The collector asks BlueZ, the Bluetooth service of Linux, for broadcasts over the system D-Bus. BlueZ shares the
adapter between programs, so the collector can run next to others that also use BlueZ, such as a Homebridge plugin.

- Node needs no special permission. On Raspberry Pi OS every user may talk to BlueZ.
- The system service must run and the adapter must be on:

```bash
systemctl is-active bluetooth
bluetoothctl show | grep Powered     # "Powered: yes"; if not: bluetoothctl power on
rfkill list bluetooth                # "Soft blocked: no"; if yes: sudo rfkill unblock bluetooth
```

- With more than one adapter, choose one with `BLUETOOTH_ADAPTER=hci1` in `.env`.
- Avoid programs that control the adapter directly (for example through `noble`). They disturb all others.

## Configuration (.env)

Both processes read `.env` from the project directory. Every setting is documented in
[`.env.example`](.env.example). The main ones:

| Variable | Default | Meaning |
|---|---|---|
| `PLANTBOOK_API_KEY` | – | Open Plant Book token, used for species search |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Where the dashboard listens |
| `READ_INTERVAL_MINUTES` | `20` | Default interval (can be changed on the setup page) |
| `SCAN_SECONDS` | `90` | How long each scan listens for advertisements |
| `BATTERY_READ_HOURS` | `24` | How often to connect to each sensor for battery/firmware; `0` = never |
| `BLUETOOTH_ADAPTER` | first one | Adapter to use, e.g. `hci1` |
| `NTFY_URL`, `WEBHOOK_URL`, `RESEND_*` | – | Alert channels (optional); email is a daily digest |
| `ALERT_AFTER_MINUTES` | `120` | How long a value must stay out of range before an alert |
| `DB_PATH` | `data/plants.db` | SQLite database file |

Restart after changing `.env`: `pm2 restart ecosystem.config.js --update-env`. If `PORT` is already used by
another program, the install script moves the dashboard to the next free port.

## Open Plant Book API key

Species names and ideal ranges come from [Open Plant Book](https://open.plantbook.io):

1. Create a free account at <https://open.plantbook.io>.
2. Open your profile's **API keys** section and generate a key (token).
3. Put it in `.env`: `PLANTBOOK_API_KEY=your-token`, then restart `plant-web`.

Each species is cached in the database after you pick it, so the API is only called while you search and assign
species. Without a key everything else still works: you can enter ideal ranges by hand on the setup page, and
until you set ranges, generic houseplant defaults are used.

## Run with PM2

```bash
npm run build
pm2 start ecosystem.config.js   # starts plant-collector and plant-web
pm2 status
pm2 logs                        # or: npm run logs
```

To start everything at boot:

```bash
pm2 startup     # prints a "sudo env PATH=... pm2 startup ..." command: copy and run it
pm2 save        # saves the current process list so it comes back after a reboot
```

Run `pm2 save` again whenever you add or remove PM2 processes.

To update after a `git pull`: `npm ci && npm run build && pm2 reload ecosystem.config.js`.

When BlueZ restarts or the adapter is switched off, the collector keeps running and reconnects by itself. As a last
resort it exits if one cycle hangs for more than 15 minutes, and PM2 starts it again.

## Using it

Open `http://<pi-address>:3000` on your phone, e.g. `http://raspberrypi.local:3000`. Add it to your home screen
for an app-like icon.

1. **Setup → New sensors.** Sensors heard by the Pi show up here with their MAC address and signal strength.
   Press **Scan now** if one is missing. Holding the sensor near the Pi helps if it is far away.
2. Give each sensor a **name** (e.g. "Monstera in the living room") and press **Add**.
3. **Search a species** (e.g. "monstera") and pick a result. Its ideal min/max moisture, conductivity, light and
   temperature are filled in automatically. You can edit them afterwards.
4. Adjust the **read interval** and **alert delay** under *Settings* if you like.

The dashboard refreshes every minute. A plant's status is one of **OK**, **Needs water**, **Needs fertilizer**,
**Too dark**, **Too bright**, **Too cold** or **Too hot**. Two extras cover the opposite ends: **Too wet** and
**Too much fertilizer**. A plant shows **No recent data** after missing about three reads.

> **Light is judged on the brightest reading of the last 24 hours**, not the current value. Otherwise every
> plant would be "too dark" at night. The card shows both values.

**Security:** the dashboard has no login. It is meant for your home network only, so do not port-forward it to
the internet. Write requests must be JSON, so other websites you visit cannot change your settings through your
browser.

## Sensor firmware

The firmware version is read from each sensor together with the battery level, and shown on its card and on the setup
page.

**Firmware 2.x (or older)** is not supported by the collector any more, because it does not broadcast readings. Update
the sensor to 3.x, which does.

**How to update** (only possible with the official app):

1. Install the official **"Flower Care"** app by **HHCC** on your phone.
2. Make sure the app has **internet access**. Use mobile data if your home network blocks it.
3. Hold the phone **within about 10 cm** of the sensor.
4. **Add the sensor** in the app and **wait for it to sync**.
5. **Accept the firmware update prompt** and keep the phone close until it finishes.
6. **Remove the sensor from the app** afterwards, so the phone does not compete with the Pi for the sensor.

> ⚠️ **Firmware updates cannot be reverted.**
> ⚠️ Some users have reported **firmware 3.2.4** behaving flakily, so updating to the very latest version is
> not necessarily better. The dashboard flags 3.2.4 sensors.

Firmware differences that matter here:

| Firmware | Readings | Battery |
|---|---|---|
| 2.x and older | Not broadcast (not supported) | Read over a connection |
| 3.0 – 3.2.0 | Broadcast | Broadcast |
| 3.2.1 + | Broadcast | **Not** broadcast: read over a connection about once a day |

## How readings are collected

Each cycle (every `interval` minutes):

1. The collector asks BlueZ to scan (Bluetooth LE only, with every broadcast reported) for up to `SCAN_SECONDS`.
2. It reads the Xiaomi MiBeacon data (service data `0xFE95`) of each broadcast. One broadcast carries one value
   (temperature, light, moisture, conductivity or battery), so the values add up during the scan. The scan stops
   early once every added sensor has reported all four readings.
3. It asks BlueZ to stop, and stores one reading per sensor. Values that were not heard stay empty; the dashboard
   uses the newest value of each metric.

Each broadcast has a counter. A broadcast that was already heard in the previous scan, or that BlueZ still remembered
from before this one, is not stored again as a new reading.

**Battery and firmware.** After a scan, the collector asks BlueZ to connect to a sensor whose battery level is older than
`BATTERY_READ_HOURS` (or whose firmware is unknown), reads characteristic `1a02`, and disconnects. It does this for one
sensor per cycle, and tries each sensor once per `BATTERY_READ_HOURS`, whether that works or not. Connecting can keep
other programs on the same adapter from hearing broadcasts for a moment: usually seconds, up to about 30 s when the sensor
does not answer. Set `BATTERY_READ_HOURS=0` to never connect. BlueZ would remember a sensor for good after a connection,
so the collector removes it again, unless you paired or trusted it yourself.

If Bluetooth fails during a scan, the collector reconnects to BlueZ and listens for the rest of the time. If it stays
broken, the setup page shows the reason and the collector tries again every minute or two.

Readings are stored in SQLite (`data/plants.db`) with timestamp, sensor MAC and source (`passive`; older rows can also be
`active`, read over a connection).

## Alerts

Alerts are optional and pluggable. Set any of these in `.env` and restart `plant-web`:

- **ntfy**: `NTFY_URL=https://ntfy.sh/<a-hard-to-guess-topic>`, then subscribe to the same topic in the ntfy app.
  Add `NTFY_TOKEN` for protected or self-hosted servers.
- **Webhook**: `WEBHOOK_URL=https://hooks.slack.com/services/...`. Alerts are POSTed as `{"text": "...",
  "title": ..., "message": ..., "kind": ...}`, which works directly with Slack incoming webhooks.
- **Email via [Resend](https://resend.com)**, as a **daily digest**: create an API key in Resend and set
  `RESEND_API_KEY`, `RESEND_FROM` and `RESEND_TO` (comma-separated for several recipients). Instead of one email
  per alert, alerts are queued and sent **once a day** at `RESEND_DIGEST_TIME` (default `08:00`, in the Pi's
  time zone; check with `timedatectl`). The email lists every problem since the previous digest, grouped by
  plant, and says whether each one is still ongoing or resolved by now. No email is sent on days without new
  problems. If the Pi is off at that time, the digest goes out when it is back; if sending fails, it is retried
  every few minutes. `RESEND_FROM` must use a domain you have verified in Resend. For a quick test without a
  domain, `onboarding@resend.dev` works, but Resend then only delivers to your own account's email address.

How it behaves:

- A problem must last at least `ALERT_AFTER_MINUTES` (also editable on the setup page) before an alert is sent
  (ntfy/webhook) or queued for the next daily digest (email).
- **Each problem is notified once.** No repeats while it persists, even across restarts, because the state is
  stored in the database.
- A problem only counts as resolved after it has been fine for the same amount of time. That keeps a value
  hovering around a limit from alerting over and over. Set `ALERT_SEND_RESOLVED=true` to get a message when a
  problem is resolved.
- A sensor going silent produces a "No recent data" alert.
- **Quiet hours** (default `21:00-08:00`, change on the setup page or with `QUIET_HOURS`, `off` to disable):
  ntfy/webhook alerts that become due at night are held and sent as one "🌅 While you slept" message when quiet
  hours end, saying for each problem whether it is still ongoing or resolved by now. The daily email is not
  affected. "Back to normal" messages are not sent during quiet hours.
- **Winter season** (default `10-01..03-01`, i.e. 1 October to the end of February; change on the setup page or
  with `WINTER_SEASON`, `off` to disable). Houseplants in Estonia and similar latitudes rest while the days are
  short, and should not be fed until growth resumes in March. During this window:
  - low conductivity is not a problem, so there are no "Needs fertilizer" alerts (an open one is dropped
    quietly). "Too much fertilizer" still alerts, since salts build up when plants barely drink.
  - the low-light limit is lowered to `WINTER_LIGHT_FACTOR` (default `0.3`) times the plant's minimum, e.g.
    1500 lx becomes 450 lx. Normal winter light stays quiet, but a plant that is too dark even for winter still
    alerts; a brighter window or a grow light helps.
  - moisture, temperature and offline alerts are unchanged.
- Use **Send test alert** on the setup page to check the configuration. It sends right away on every channel,
  including email.

To add another channel, implement the `Notifier` interface in `src/lib/notifiers.ts` and register it in
`createNotifiers`.

## Troubleshooting

First try re-running `./scripts/install.sh`: it repairs packages, permissions and PM2, then reports what is still
wrong.

| Symptom | Things to check |
|---|---|
| Setup page or collector log says the adapter is switched off or not found | `bluetoothctl show`, `rfkill list`, `ls /sys/class/bluetooth`. Check that `dtoverlay=disable-bt` is not in `/boot/firmware/config.txt`, and `BLUETOOTH_ADAPTER` if you set it |
| `StartDiscovery failed`, `system bus` errors | `systemctl status bluetooth dbus`. The collector recovers by itself once BlueZ works again |
| Dashboard address shows another app or `{"error":"Unauthorized"}`; `plant-web` keeps restarting in `pm2 status` | Its port is used by another program (`plant-web` logs "Port … is already used"). Re-run `./scripts/install.sh`: it picks a free port, saves it as `PORT` in `.env` and prints the new address. To see what uses a port: `sudo ss -ltnp \| grep :3000` |
| Sensor never shows up | Move it closer, press **Scan now**, check its battery (CR2032). Close the Flower Care app on your phone: a connected phone stops the sensor from advertising |
| "Not heard during the last scan" | Range or battery. Increase `SCAN_SECONDS` if it only happens sometimes |
| "Heard … but it broadcast no new readings" | Firmware 2.x does not broadcast them: update the sensor. With 3.x, increase `SCAN_SECONDS` |
| "Battery refresh failed" on the setup page | Readings are not affected. The collector tries again after `BATTERY_READ_HOURS`. "no characteristic 1a02" means that this sensor does not offer its battery level |
| Every sensor "not heard" at once | Another program may be controlling the adapter directly. If it lasts: `sudo systemctl restart bluetooth` (this briefly interrupts other Bluetooth programs too) |
| Readings for some values are missing | 3.x sensors broadcast each value separately. A longer `SCAN_SECONDS` collects more of them per cycle |
| Collector shows "has not reported yet" on the setup page | `pm2 status`, `pm2 logs plant-collector` |
| Species search fails | `PLANTBOOK_API_KEY` set? Does the Pi have internet access? |

Set `DEBUG_LOG=true` for more verbose logs.

**Inspecting a sensor.** `./scripts/inspect.sh <MAC>` (or `npm run inspect -- <MAC>`) listens for a minute and prints
every different broadcast of a sensor, raw and decoded. Without a MAC it lists the sensors in range. It only listens,
so the collector can keep running. The output is saved to `data/inspect-<MAC>.txt`.

## Development

```bash
npm run build          # compile
npm test               # build + unit tests (node:test)
npm run demo           # create data/demo.db with fake sensors and 30 days of data
npm run demo:web       # dashboard on http://localhost:3001 using the demo database
npm run dev:web        # web server with the real database
npm run dev:collector  # collector in the foreground (needs Bluetooth)
```

The demo needs no Bluetooth, so you can work on the dashboard on any computer.

Project layout:

```
src/
  config.ts            env/.env handling
  db.ts                SQLite schema, migrations and queries
  plants.ts            builds the per-plant view (values, ranges, status, firmware)
  collector/
    index.ts           scheduling, status, watchdog
    cycle.ts           one cycle: listen, then store
    scanner.ts         listening window, new vs. repeated broadcasts, recovery
    battery.ts         battery/firmware read over a connection
    bluez.ts           BlueZ over D-Bus
  web/
    index.ts           routes, static files
    http.ts            tiny router on node:http
    alerter.ts         periodic alert evaluation
  lib/                 pure logic (unit tested)
    miflora.ts         MiBeacon and battery/firmware parsing
    firmware.ts        firmware detection and advice
    status.ts          range checks and plant status
    alerts.ts          alert de-duplication state machine
    digest.ts          daily email digest: schedule and aggregation
    plantbook.ts       Open Plant Book client
    notifiers.ts       ntfy, webhook, Resend email
    retry.ts           timeouts and retries
  tools/demo.ts        demo data generator
public/                dashboard + setup pages (plain HTML/JS/CSS, Chart.js)
test/                  unit tests; mock-bluez.ts simulates BlueZ on a private message bus
```

API (JSON): `GET /api/plants`, `GET /api/plants/:mac/history?days=7|30`, `GET /api/sensors`,
`PUT /api/sensors/:mac` (`adopted`, `name`, `species`, `ranges`), `POST /api/sensors/:mac/species` (`pid`),
`DELETE /api/sensors/:mac`, `GET /api/species/search?q=`, `GET|PUT /api/settings`, `POST /api/scan`,
`POST /api/alerts/test`.

## Library choices

| Need | Choice | Why |
|---|---|---|
| Bluetooth | `@homebridge/dbus-native` | Talks to BlueZ over D-Bus in pure JavaScript. The adapter stays shared with other programs |
| Storage | `better-sqlite3` | Synchronous, fast, zero-config. WAL mode lets the two processes share one file |
| Web server | **`node:http`** instead of Fastify/Express | There are only a few JSON routes and static files, which a ~100-line router covers. One less dependency tree to install and audit on the Pi |
| Charts | `chart.js` | Served from `node_modules` by the Pi itself, so the dashboard works without internet |
| `.env` | **`process.loadEnvFile`** (built into Node) instead of `dotenv` | No dependency needed |
| Tests | **`node:test`** instead of Jest/Vitest | Built into Node |
| TypeScript | `tsc` → CommonJS in `dist/` | PM2 runs plain JS, so no runtime transpiler is needed on the Pi |

Runtime dependencies: `@homebridge/dbus-native`, `better-sqlite3`, `chart.js`. Dev: `typescript` and type packages.
