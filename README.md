# Omnium Enhanced Map Card

A Home Assistant Lovelace card that shows where people have been on **Google Maps**: a clean track instead of a cloud of dots.

![Omnium Enhanced Map Card: a day of one person's track with stops and the timeline](https://raw.githubusercontent.com/peter-gabriel/omnium-enhanced-map-card/main/docs/screenshot.png)

*Screenshots use fictional people and places.*

- **GPS noise filtered:** points with a high `gps_accuracy` and jumps that go and come back are dropped.
- **Stops instead of dots:** time spent in one place becomes a single marker with its duration (e.g. `2h07`). The name of the HA zone is used when there is one.
- **One person at a time:** a colored chip per person at the top, plus "All".
- **Any date and time window:** the calendar button opens a panel to pick a start and end (up to 31 days), with *Today* and *Yesterday* shortcuts. The 6h / 24h / 3d / 7d buttons go back to the recent view.
- **Timeline:** shown next to the map, or below it on narrow screens. Clicking a stop pans the map to it. A toolbar button hides it to see the map full size; the choice is remembered per browser.
- **Readable direction:** older parts of the track fade out, and arrows show the direction of travel.
- **Live updates:** new positions are added without reloading the map. Every map creation counts as one Google map load.
- **High-accuracy GPS control:** one button per person turns the Android companion app's high-accuracy mode on or off. The card also sets the update interval for it (see [High-accuracy mode](#high-accuracy-mode)).
- **Localized:** Brazilian Portuguese, Spanish and English, following your HA user language. Anything else falls back to English.

## Installation

The card is not in the default store yet, so you add it by its GitHub link. Updates then arrive with each new release.

### Marketplace (newer Home Assistant versions)

1. Open **Marketplace** in the sidebar and click **Add from link** (top right).
2. Paste `https://github.com/peter-gabriel/omnium-enhanced-map-card` and click **Add**.
3. Search for **Omnium Enhanced Map Card**, open it and click **Install**.
4. Reload the browser when asked.

The Marketplace adds the dashboard resource for you.

### HACS

1. In HACS → ⋮ → **Custom repositories**, add `https://github.com/peter-gabriel/omnium-enhanced-map-card` with the type **Dashboard**.
2. Search for **Omnium Enhanced Map Card**, download it, and reload the browser.

HACS adds the dashboard resource for you.

### Manual

1. Download `omnium-enhanced-map-card.js` from the [latest release](https://github.com/peter-gabriel/omnium-enhanced-map-card/releases/latest).
2. Copy it to `/config/www/`.
3. Add it under **Settings → Dashboards → ⋮ → Resources** as `/local/omnium-enhanced-map-card.js`, with the type *JavaScript module*.

If you switch from a manual install to the Marketplace or HACS, delete the old `/local/omnium-enhanced-map-card.js` resource. Otherwise the card is loaded twice.

## Configuration

```yaml
type: custom:omnium-enhanced-map-card
api_key: YOUR_KEY             # Maps JavaScript API key (required)
map_id: YOUR_MAP_ID           # optional; DEMO_MAP_ID is used when omitted
entities:                     # person.* or device_tracker.* entities (required)
  - person.alice
  - entity: person.bob
    name: Bob
    color: '#EA4335'
    gps_button:               # optional, see "High-accuracy mode"
      notify: notify.mobile_app_bobs_phone
      entity: binary_sensor.bobs_phone_high_accuracy_mode
hours_to_show: 24             # initial period; the toolbar offers 6h / 24h / 3d / 7d
max_accuracy: 75              # m: less accurate points are only used if they fit the route
stop_radius: 50               # m: radius treated as "the same place"
stop_minutes: 5               # min: minimum time for a stop
height: 100%                  # default 450px; use 100% in a panel view
gesture_handling: greedy      # greedy | cooperative | auto | none
snap_to_roads: true           # optional, see "Snap to roads (OSRM)"
```

| Option | Default | Description |
| --- | --- | --- |
| `api_key` | — | Google Maps JavaScript API key. |
| `map_id` | `DEMO_MAP_ID` | Map ID from Google Cloud, for custom map styles. |
| `entities` | — | List of entity ids, or objects with `entity`, `name`, `color`, `battery` and `gps_button`. `battery` is the phone's battery level sensor; it is found automatically from the tracker's device when omitted (see "When a phone stops reporting"). |
| `hours_to_show` | `24` | Hours of history loaded at start. |
| `max_accuracy` | `100` | Points with `gps_accuracy` above this (m) are only used when they fit the route between accurate points (see below). Above 4× this value they are always ignored. |
| `stop_radius` | `75` | Movements within this radius (m) count as staying in place. |
| `stop_minutes` | `5` | Minimum minutes in place to show a stop. |
| `height` | `450px` | Card height. Use `100%` in a panel view. |
| `gesture_handling` | `greedy` | Google Maps gesture handling. |
| `buttons` | — | Extra icon-only buttons that call any action (see below). |
| `snap_to_roads` | off | `true` draws trips along the streets with OSRM through `rest_command.osrm_match`. Or `{ service: rest_command.my_osrm, radius: 25 }` to choose the action and the matching radius in metres (see below). |
| `pin_lock` | off | `true` asks for a 6-digit PIN before showing the map, and again after 15 minutes without use. Or `{ timeout_minutes: 5 }` to choose the time (see "PIN lock"). |

The values that work best depend on your phones. A 50 m radius with a 75 m accuracy filter usually keeps a whole stay at home as one stop. Smaller values break it into many short stops.

### How the track is cleaned

- **Inaccurate points:** while moving, phones often report fixes with 80–200 m accuracy, and such a fix may be the only sample of a street. A point less accurate than `max_accuracy` is kept when it fits between the accurate points before and after it. It is dropped when it "goes out and comes back", which is the typical network fix while someone stands still. It is also dropped when it is more than 4× `max_accuracy`.
- **Spikes:** a jump that would need more than 70 m/s in both directions is removed.
- **Stops:** points that stay within `stop_radius` for at least `stop_minutes` become one stop. A single point only counts as a stop when the phone then stayed silent for much longer than its usual reporting interval. Otherwise a slow trip with one sample every few minutes would turn every sample into a stop.

### When a phone stops reporting

A phone that stands still may go quiet for hours, so silence alone is not shown. The card marks a period without reports only when it has evidence that something went wrong:

- **Out of battery:** the last battery reading before the silence was 5% or less. The card reads the battery level sensor that the Companion app creates on the same device as the person's tracker.
- **Stopped reporting:** the phone was silent for at least 30 minutes and reappeared more than 500 m away. It moved without reporting, for example because the app was closed, location was turned off or there was no data connection.

The silence must also be at least 15 minutes and 3× the phone's usual reporting interval. Battery readings count as signs of life, so a phone whose battery sensor kept updating was not off.

With a person selected, each period shows on the map as a grey marker where the phone went quiet and as an entry in the timeline, with its length and the last battery level. While a phone is still off, the person's marker shows a battery icon and how long it has been silent.

### Track settings in the card

The **settings button** (sliders icon) in the toolbar opens a panel where you can change three values live:

- stop radius;
- accuracy filter;
- minimum stop time.

Changes are saved in that browser only and override the YAML. **Restore YAML defaults** goes back to the configured values.

![Settings panel with the map settings and the phone's high-accuracy interval](https://raw.githubusercontent.com/peter-gabriel/omnium-enhanced-map-card/main/docs/settings.png)

### Extra toolbar buttons

```yaml
buttons:
  - icon: mdi:bell
    name: Ping phone
    action: notify.mobile_app_alices_phone
    data: { message: Where are you? }
  - icon: mdi:lightbulb          # toggle: green while `entity` is on
    icon_off: mdi:lightbulb-off
    action: light.toggle
    entity: light.porch
    data_on: { entity_id: light.porch }
    data_off: { entity_id: light.porch }
```

## Snap to roads (OSRM)

Phones in normal mode report one position every few minutes, so a plain track cuts across blocks between two samples. With `snap_to_roads`, the card sends each trip (the part between two stops) to an [OSRM](https://project-osrm.org/) server. OSRM's *map matching* returns the most likely route along the streets, and the card draws that route instead of straight lines.

- **Requests go through Home Assistant.** The card calls a Home Assistant action that forwards the request to OSRM and returns its answer. This works at home and away (through the app or your external URL), and your location data never leaves Home Assistant.
- **Each trip is matched once.** The result is cached in the browser, which keeps up to 200 trips, so reopening the map does not call OSRM again.
- **Failures fall back to straight lines.** If OSRM is down, finds no match or returns a detour much longer than the trip, that trip keeps its straight lines.
- **You can turn it off per browser.** The **Follow the streets (OSRM)** switch in the settings panel turns it off and on, for example to compare with the raw track.

### Setup

1. **Run OSRM as a local app.** Copy [`extras/osrm-app`](extras/osrm-app) to the `/local_apps/osrm` folder of your Home Assistant OS host. Older versions use `/addons/osrm`. Then go to **Settings → Apps → App store → ⋮ → Check for updates**, install **OSRM map matching** and start it.
   - On the first start the app downloads an OpenStreetMap extract, crops it to `bbox` and prepares the map. For a metropolitan area this takes a few minutes. Afterwards the app uses about 150 MB of RAM.
   - Set `region_url` (a [Geofabrik](https://download.geofabrik.de/) `.osm.pbf`) and `bbox` (`min_lng,min_lat,max_lng,max_lat`) in the app's configuration to cover where your people go.
   - **Memory:** preparing a map needs much more RAM than serving it. On a test machine with 8 GB, a ~430 MB regional extract could not be prepared whole: it ran out of memory above 4.9 GB. Cropping it to a ~2° × 1.7° area peaked at about 1.9 GB for about a minute, and the app then served it with about 260 MB. If preparation gets killed, use a smaller `bbox`.
   - The downloaded extract is kept, so changing only `bbox` or `profile` does not download it again.
2. **Add the action.** Copy [`extras/rest_command.yaml`](extras/rest_command.yaml) to `/config/rest_command.yaml`, add `rest_command: !include rest_command.yaml` to `configuration.yaml`, and restart Home Assistant.
   - Inside Home Assistant the app is reachable as `http://local-osrm:5000`, so its port is closed on your network by default. To query OSRM from another machine, set a host port in the app's **Network** settings.
3. **Turn it on in the card** with `snap_to_roads: true`.

The matching radius (25 m by default) is how far a point may be from the road it is matched to. The accuracy that phones report is often much worse than the real error, so a small fixed radius matches the actual street better than the reported accuracy.

## PIN lock

With `pin_lock: true`, the card shows a lock screen instead of the map:

- **First use:** you create a 6-digit PIN and type it twice. Repeated digits and runs such as `123456` are refused.
- **Afterwards:** the card asks for the PIN before loading any history. After 15 minutes without use (or `timeout_minutes`), it locks again and clears the map and the timeline. The lock button in the toolbar locks it right away.
- **Storage:** the PIN is stored only as a salted PBKDF2-SHA-256 hash (210,000 iterations), in your Home Assistant user data. It is the same on all your devices and is not erased when a browser's data is cleared.
- **Wrong PINs:** after 5 wrong PINs, no PIN is accepted for 30 seconds. Each further mistake doubles the wait, up to 15 minutes. The count is shared by all your devices.
- **Route cache:** with the lock on, the street geometry from OSRM is kept in memory only, not in the browser's storage.

> [!IMPORTANT]
> The PIN only hides this card. It stops someone who picks up your unlocked phone or tablet from glancing at the map. It does **not** protect the data: Home Assistant still sends the locations to anyone logged in as you, and the History and Map panels show them. For real protection, lock the Companion app or the device itself, and give other people their own non-admin accounts.

**Forgot the PIN?** Open the browser console on any Home Assistant page while logged in as yourself and run:

```js
document.querySelector('home-assistant').hass.callWS({ type: 'frontend/set_user_data', key: 'enhanced_map_card_pin', value: null })
```

The card then asks you to create a new PIN.

## High-accuracy mode

The Android Home Assistant companion app normally reports location only every few minutes, or when it detects significant movement. This saves battery, but the track gets coarse: corners are cut and short trips can be missed.

**High-accuracy mode** makes the app keep the GPS on and report a position at a fixed interval (for example every 30 s). The track becomes much more detailed, at the cost of more battery use. While it is on, the app shows a persistent "High accuracy mode" notification. The mode is Android-only; the iOS app has no equivalent. For people whose phone is an Apple device in Home Assistant, the card hides the GPS button and the phone settings, even if `gps_button` is configured.

The card controls the mode by sending [notification commands](https://companion.home-assistant.io/docs/notifications/notification-commands/) to the phone through its `notify.mobile_app_*` service:

| What | Message | `data` |
| --- | --- | --- |
| Turn on / off | `command_high_accuracy_mode` | `command: turn_on` / `turn_off` (or `force_on` / `force_off`) |
| Set the interval | `command_high_accuracy_mode` | `command: high_accuracy_set_update_interval`, `high_accuracy_update_interval: <seconds>` |
| Refresh sensors | `command_update_sensors` | — |

### Setting it up

1. **On the phone**, make sure the *Background location* sensor is enabled. You can find it in the companion app under *Settings → Companion app → Manage sensors*. Also give the app *"Allow all the time"* location access and turn off battery optimization for it.
2. **In Home Assistant**, open the phone's device page and enable two sensors, which are disabled by default:
   - `binary_sensor.<phone>_high_accuracy_mode`;
   - `sensor.<phone>_high_accuracy_update_interval`.

   Then open the app once, so that it reports their values.
3. **In the card**, add `gps_button` to the person:

   ```yaml
   entities:
     - entity: person.alice
       gps_button:
         notify: notify.mobile_app_alices_phone
         entity: binary_sensor.alices_phone_high_accuracy_mode
         force: false   # true uses force_on/force_off, overriding the app's own conditions
   ```

### Using it from the card

- **Toggle:** select the person and a GPS button appears in the toolbar. It shows the current state:
  - green: on;
  - grey: off;
  - dashed outline: unknown, usually because the sensor is not enabled yet or has not reported.

  Tap it to switch the mode. The button is hidden in the "All" view.
- **Interval:** with the person selected, open the settings panel. The **"&lt;name&gt;'s phone"** section has quick choices from 10 s to 5 min. Tapping one sends the interval to the phone and asks the app to refresh its sensors.
  - Lower values give a more detailed track and use more battery.
  - The interval only matters while high-accuracy mode is on.

  The app is often slow to update its interval sensor. Until it does, the panel shows the last value you sent with a "sent" note.
- **Minimum accuracy:** the app's own minimum accuracy cannot be changed remotely. The companion app has no command for it. Set it on the phone under *Manage sensors → Background location*. The card's **Accuracy filter** is separate: it only decides which points the map uses.

**Tip:** the app can also turn high-accuracy mode on by itself when you enter a zone, or when it connects to a Bluetooth device such as a car. Find these options in the same *Background location* screen.

## Google Cloud setup

1. Create a project in the [Google Cloud console](https://console.cloud.google.com/), enable billing, and enable the **Maps JavaScript API**.
2. Create an API key and restrict it:
   - **Application restriction → Websites:**
     - `http://homeassistant.local:8123/*`;
     - your external URL, e.g. `https://your-ha.example.com/*`.
   - **API restriction:** Maps JavaScript API only.
3. Optionally, create a **Map ID** (type JavaScript, vector) to use custom map styles.
4. Set a **budget alert** and a daily quota for map loads.

Google bills Dynamic Maps per *map load*, which happens each time the card creates a map. Position updates do not create new loads. Personal use usually stays well within the monthly free tier, but check the current pricing.

## Development

```bash
npm install
npm test          # GPS filter, stop detection and i18n tests
npm run build     # outputs dist/omnium-enhanced-map-card.js
```

### Quick dev loop

```bash
npm run dev
```

This rebuilds on every change and serves the file at `http://<your-machine-ip>:5180/omnium-enhanced-map-card.js`. Add that URL as a resource on a test dashboard, then refresh HA after each change.

### Adding a language

UI strings live in [`src/i18n.ts`](src/i18n.ts). Add a dictionary of type `Strings` and map its language prefix in `strings()`.

### Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the branching model (git flow), the pull request flow and how releases are made.

## License

[MIT](LICENSE)
