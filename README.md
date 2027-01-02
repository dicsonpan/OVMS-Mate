# OVMS Mate

<div align="center">

<img src="public/logo.svg" width="88" height="88" alt="OVMS Mate logo" />

<br/>

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![React](https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB)
![MQTT](https://img.shields.io/badge/MQTT-3C5280?style=for-the-badge&logo=eclipse-mosquitto&logoColor=white)
![Capacitor](https://img.shields.io/badge/Capacitor_8-119EFF?style=for-the-badge&logo=capacitor&logoColor=white)
![HarmonyOS](https://img.shields.io/badge/HarmonyOS_Stage-ArkWeb-000000?style=for-the-badge)
![License](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)

**A TeslaMate-inspired monitoring dashboard for [OVMS](https://www.openvehicles.com/), built for the BMW i3.**<br/>
**One Cloudflare backend, four clients: Web, Android, HarmonyOS NEXT, and a native WeChat mini program.**

</div>

---

## What this is

OVMS Mate reads the metrics an OVMS module publishes, works out when you were
driving and when you were charging, and shows the result: live status, a map,
a drive log with routes and efficiency, and a charging history with peak/valley
tariff cost.

It is tuned for the **BMW i3**, which has a peculiarity that shapes the whole
design: the car stops answering on the OBD-II port a few seconds after it is
locked, and the i3 module then stops polling. Between real observations the
module keeps publishing its *last known* values roughly every couple of seconds.
A metric is therefore often **defined but hours old**, and when the car is locked
it may be around **half an hour** before the module can read anything genuinely new
from the car. Two consequences follow everywhere in this codebase:

1. **Honesty about freshness.** The UI states whether the car is live instead of
   pretending old numbers are current (see [Freshness](#freshness)).
2. **Write economy.** Idle telemetry is treated as a heartbeat, not new
   information. Everything is sized to fit inside the **Cloudflare Workers Free**
   plan (see [Write economy and Free-plan budgets](#write-economy-and-free-plan-budgets)).

The browser interface (简体中文 or English, see
[Internationalisation](#internationalisation-zh-cn-en)) is the full product;
native shells and the mini program are read-only companions built on top of the
same data.

## Clients at a glance

| Client | Where it lives | Auth | Transport | Status |
|---|---|---|---|---|
| **Web SPA** | `App.tsx`, `components/`, `services/` — served by the Worker from `dist/` | `__Host-ovmsmate_session` HttpOnly cookie | Relative `/api/*` (CSRF header `X-Requested-With: ovmsmate`) + `wss://…/stream` | Full feature set (live stream, map, drives, charges, tariffs, vehicle/credential admin, tokens, beta review). UI in 简体中文 or English; map engine picked by viewer location |
| **Android shell** | `android/` (Capacitor 8.7.2, Java `MainActivity`), `capacitor.config.ts` | Same cookie as Web — WebView document origin **is** `https://ovmsmate.com` | Same as Web, zero backend changes | Builds in CI (debug APK artifact verified). Online shell only; release APK requires your own signing key |
| **HarmonyOS NEXT shell** | `harmony/` (Stage model, ArkTS, ArkWeb `Web` component) | Same cookie as Web — ArkWeb loads `https://ovmsmate.com` | Same as Web, zero backend changes | Builds in Huawei Cloud DevSpace (`unsigned` HAP). Device install needs a Huawei debug/release certificate + profile |
| **WeChat mini program** | `ovmsmate/` (native mini program, not web-view) | Bearer personal token `ovms_…` (`Authorization: Bearer`) stored in `wx.setStorageSync` | `wx.request` → `/api/v1/*` (HTTPS) | Four pages, read-only v1: live status, drive/charge list, summary metrics + simple bar curve. No trajectory map yet; not uploaded to WeChat review |

## Architecture

The module speaks OVMS's native **V3 protocol** (MQTT). Everything server-side runs on Cloudflare.

```mermaid
graph LR
    Car["OVMS module<br/>(in the BMW i3)"] -- "MQTT V3 (plaintext 18884)" --> Broker["mosquitto<br/>mqtt.ovmsmate.com"]
    Broker -- "subscribe ovmsmate/#" --> Bridge["bridge<br/>(Node, next to broker, systemd)"]
    Bridge -- "HTTPS POST /api/ingest<br/>HMAC-SHA256" --> Worker["Cloudflare Worker<br/>ovmsmate.com / api.ovmsmate.com"]
    Bridge -- "poll GET /api/bridge/jobs<br/>ack POST /api/bridge/jobs/ack" --> Worker
    Worker --> VS["Durable Object<br/>VehicleState (1 per car)"]
    Worker --> PH["Durable Object<br/>PasswordHasher (PBKDF2)"]
    VS --> D1[("D1 SQLite<br/>relational data")]
    VS --> R2[("R2<br/>raw NDJSON archive")]
    VS -- "KV: tokens & rate limits" --> KV[("Cloudflare KV")]
    Worker -- "static assets (dist/)" --> Web["Web SPA / Android / HarmonyOS WebView"]
    Web -- "WebSocket /stream" --> VS
    Web -- "/_TMapService (key proxy)" --> TMap["Tencent Location Service"]
    MP["WeChat mini program<br/>ovmsmate/"] -- "Bearer ovms_ token" --> Worker
```

Why this shape:

* **The module cannot do HTTPS well.** Measured on firmware 3.3.006: a plaintext
  HTTP request takes ~500 ms, an HTTPS one 10–16 s because the TLS handshake
  dominates. High-frequency HTTPS push from the module is not viable; MQTT keeps
  one long-lived connection and pays the handshake once.
* **The module has no crypto API.** Its JavaScript engine exposes no hashing or
  encryption, and pure-JS AES is too slow — so "plaintext HTTP + app-layer crypto"
  is out. Instead, per-tenant credentials are scoped to `ovmsmate/<tenant>/` on
  the broker, and the bridge authenticates to the Worker with HMAC-SHA256.
* **The drive/charge state machine must see every update in order.** A
  `VehicleState` Durable Object per vehicle gives single-threaded serialisation,
  co-located trip state, and WebSocket fan-out in one place.
* **The broker host never needs an inbound admin port.** Tenant create/delete
  jobs are queued in D1 (`mqtt_jobs`); the bridge polls them over its existing
  outbound HTTPS channel, edits the mosquitto password file, reloads mosquitto,
  and acknowledges.

### Repository layout

| Path | What it is |
|---|---|
| `worker/` | Cloudflare Worker entry, routes, scheduled retention (`index.ts`) |
| `worker/vehicle-state.ts` | `VehicleState` Durable Object: state machine host, D1/R2 writes, write elision, WebSocket fan-out |
| `worker/hasher.ts` | `PasswordHasher` Durable Object: PBKDF2-HMAC-SHA256 offloaded from the outer Worker's 10 ms CPU budget |
| `worker/status.ts` | Single source of truth for activity, lock/door/charging/freshness derivation (`deriveStatus`, `deriveChargeSignals`) |
| `worker/metrics.ts` | Raw OVMS strings → typed `Snapshot`; `IMMEDIATE_METRICS` list |
| `worker/trips.ts` | Drive/charge state machine (`step`), session summaries, minute aggregates |
| `worker/cost.ts` | Peak/valley tariff cost (`computeChargeCost`), shared by DO ingest and read APIs (`enrichChargeCosts`) |
| `worker/api.ts` | Browser session-authenticated REST API (`/api/vehicles…`, `/api/locations…`) |
| `worker/api-v1.ts` | Read-only Bearer-token agent API (`/api/v1/*`), also consumed by the mini program |
| `worker/tokens.ts` | Personal access tokens (`ovms_…`), SHA-256 hashed in KV |
| `worker/auth.ts`, `worker/beta.ts`, `worker/lib.ts` | Sessions, password reset/verification, rate limits (KV), closed-beta review |
| `worker/ingest.ts` | Bridge ingest (`POST /api/ingest`) and provisioning job endpoints |
| `bridge/` | Node bridge (`src/index.ts`); `build.mjs` bundles `dist/bridge.cjs` (CJS, zero runtime npm deps) |
| `App.tsx`, `components/`, `services/` | React SPA (tabs: Home, Map, Drives, Charging, Cars, Settings, plus Review for admins) |
| `i18n/` | `zh-CN.ts` and `en.ts` message dictionaries; `en` is typed against `zh-CN`, so a missing key fails `tsc` |
| `services/i18n.tsx` | Locale resolution, `useI18n()` / `t()`, memoised `Intl` formatters |
| `services/mapProvider.ts` | Which map engine to render, from the viewer's country, plus `?map=` and the Settings override |
| `services/coords.ts`, `services/geocode.ts` | WGS-84 → GCJ-02 conversion; provider-aware reverse geocoding with a small cache |
| `components/map/` | `LeafletMap.tsx` (OpenStreetMap) and `TencentMap.tsx` (Tencent Location Service), both lazy-loaded |
| `worker/map-proxy.ts` | Injects `TMAP_KEY` server-side for the Tencent SDK under `/_TMapService` |
| `public/`, `brand/` | Web icons, `manifest.webmanifest` (PWA-installable metadata), and the full logo kit (SVG/PNG sources, brand sheet HTML) |
| `capacitor.config.ts`, `android/` | Capacitor 8 Android shell (`com.ovmsmate.app`) |
| `harmony/` | HarmonyOS NEXT ArkTS Stage shell (`com.ovmsmate.app`) |
| `ovmsmate/` | Native WeChat mini program |
| `migrations/` | D1 migrations: `0001_init.sql`, `0002_beta_access.sql`, `0003_drop_ai_configs.sql`, `0004_telemetry_extra.sql`, `0005_charge_cost_breakdown.sql` |
| `scripts/` | `check-shell-origins.mjs` (`guard:shells`), `migrate-supabase.mjs`, `backfill-charge-costs.mjs` |
| `docs/SHELLS_ANDROID_HARMONY.md` | Detailed shell rationale, cloud build walk-through and release blockers |
| `.github/workflows/build-android.yml` | GitHub Actions cloud debug APK build (runs on pushes to `main` touching shell/SPA files, or manually) |
| `wrangler.toml` | Worker bindings, vars, custom domains, cron |

## Freshness

The i3's OBD-II gateway sleeps when the car is locked. `xi3.s.pollermode` says
what the module can currently see:

| Mode | Meaning |
|---|---|
| 0 | Car asleep, no OBD-II traffic |
| 1 | OBD-II awake, traffic seen |
| 2 | Ready to drive or driving |
| 3 | Charging |

A snapshot is **live** (`isLive()` in `worker/metrics.ts`) when `pollerMode > 0`
(falling back to `obdAlive`, then `carAwake || carOn` only when `pollermode` has
never been published), and `s.v3.connected` is not `false`.

When the car is asleep the dashboard shows the last known values behind an
explicit banner and labels badges "最后已知". One trap worth knowing:
`xi3.s.age` ("minutes since we last got data") is a **retained** metric — the
module publishes `0Min` and stops updating it, so a snapshot taken an hour after
the car fell asleep still reports an age of zero. `freshness()` therefore returns
`ageSeconds: null` whenever the car is not live.

## Vehicle status and charging signals

Lock, door and charging badges are derived on the server in `worker/status.ts`
and shipped on WebSocket frames, `/api/vehicles/:id/latest` and
`/api/v1/vehicles/:id/status`. Clients display them; they do not re-derive them.

OVMS publishes only *changed* metrics and the i3 module does not clear the
generic `v.c.charging` / `v.c.state` metrics — on the live car those stayed at
`yes` / `charging` for six hours after unplugging. Charging therefore requires
live data plus physical evidence: `xi3.s.pollermode == 3`, AC phase power, DC
power / contactor state, or negative `v.b.power` with pilot signal.
`v.c.charging` is not trusted.

Locks (`v.e.locked`) and doors (`v.d.*`) are tri-state (`true` / `false` / null)
and labelled "最后已知" when the car is asleep.

## Position

Coordinates are reported only when the module says it has a GNSS fix
(`v.p.gpslock`). After losing lock the module leaves its last coordinates in
place and only publishes changed metrics, so without this gate stale coordinates
would be rebroadcast forever. Measured on this car: `location status` reported
`0.000000,0.000000 (without GPS lock)` while `v.p.latitude` still held a
plausible Shanghai coordinate. The module also omits `v.p.gpslock` entirely when
it sees no satellites, so an absent `gpslock` is treated as "no fix" (`lat`/`lng`
return `null` and `freshness.gpsFix` is `false`).

## Internationalisation (zh-CN, en)

Two locales, no i18n library. `services/i18n.tsx` resolves the locale once,
before the first render, in this order:

1. `?lang=zh-CN` / `?lang=en` in the URL — shareable, so a screenshot link keeps
   its language
2. `localStorage["ovmsmate:locale"]` — the user's explicit choice
3. `navigator.languages` — first run on a device
4. `en` — an unknown language must not fall back to Chinese

It keeps `document.documentElement.lang` in sync and exposes `useI18n()`
(`locale`, `setLocale`, `t(key, params)`) plus memoised `Intl` formatters for
dates and numbers. The switch (`components/LanguageSwitch.tsx`) is on the
sign-in screen and in Settings, because a visitor should not have to sign in
before they can read the form.

The dictionaries in `i18n/` are flat key → string maps, and `en` is typed as
`Record<MessageKey, string>` where `MessageKey` is derived from `zh-CN`. A key
that exists in one language and not the other — or a typo in a `t()` call —
fails `npx tsc --noEmit` instead of quietly showing Chinese to an English user
at runtime. That is the whole reason for not using a library here: the app needs
key lookup with interpolation, a persisted choice and locale-aware formatting,
and the type checker does the missing-translation work for free.

Not translated yet: the messages the Worker returns (`error` strings,
`freshness.reason`) and its transactional mail are Chinese-only — they need error
codes rather than sentences before they can follow the locale — and the WeChat
mini program carries its own hardcoded copy.

### Adding a language

1. Copy `i18n/en.ts` to `i18n/<locale>.ts` and translate the values; the
   `Record<MessageKey, string>` type keeps every key present.
2. Add the locale to `LOCALES` and `DICTS` in `services/i18n.tsx`, and teach
   `normalise()` which `navigator.languages` tags map onto it.
3. Nothing else. `t()`, the `Intl` formatters and the language switch follow
   `locale`, and the map engine deliberately does not — it follows the viewer's
   country, so a new language cannot accidentally change which base map a user
   sees.

Traditional Chinese is the obvious next one. Note that `normalise()` currently
folds every `zh*` tag into `zh-CN`, so `zh-TW` has to be split out there when
that locale is added.

## Maps and coordinates

The map engine follows **where the viewer is**, not the interface language.
OpenStreetMap tiles are unreachable from inside China, which is the entire reason
this section exists:

| Viewer location | Engine |
|---|---|
| China — mainland, Hong Kong, Macao, Taiwan | Tencent Location Service (JavaScript API GL) |
| Everywhere else | Leaflet + OpenStreetMap (the original map) |

The country comes from Cloudflare's edge (`request.cf.country`) through the
`/_TMapService/status` probe, so there is no permission prompt, no third-party IP
lookup and no location data leaving the app. The rule lives in
`services/mapProvider.ts`; `components/LiveMap.tsx` only dispatches, and both
engines are `lazy()` chunks (Leaflet ≈ 157 kB, Tencent ≈ 4 kB), so a session in
China never downloads Leaflet and vice versa.

Two escape hatches, because edge geolocation is not perfect — a mainland viewer
behind a foreign VPN would otherwise be served a map that cannot load:

* `?map=tencent` / `?map=leaflet` — applies to that page load only
* Settings → Map → Auto / Tencent Maps / OpenStreetMap — persisted in
  `localStorage["ovmsmate:map"]`

If the probe fails (offline, Worker unreachable) the language is the only signal
left, and a Chinese UI is the better guess for a viewer in China.

### Coordinates

The database keeps what the module reported: **WGS-84**. Domestic base maps are
GCJ-02, so a WGS-84 point drawn on one lands 100–700 m away from where the car
actually is. `services/coords.ts` converts at render time and nowhere else —
which is also what makes switching between two GCJ-02 providers free, and why a
drive trajectory of ~2000 points is converted locally instead of through a
metered endpoint that caps a request at 40–100 points.

`needsGcj02()` follows Tencent's own rule rather than the conventional bounding
box: GCJ-02 on the mainland and in Hong Kong and Macao, WGS-84 for Taiwan and
overseas. Taiwan sits inside the usual box and would otherwise be converted by
mistake.

### The key never reaches the browser

A key in a public bundle is a key anyone can lift and spend, so the Tencent SDK
is loaded without one: `window._TMapSecurityConfig.serviceHost` points at this
app's own Worker, and `worker/map-proxy.ts` appends `TMAP_KEY` before forwarding
the four endpoints the SDK uses (`pingd`, `checkKey`, `oversea`, `service`). The
proxy is session-gated, so it cannot be turned into a free relay, and
`/_TMapService/status` reports whether a key is configured so a missing secret
shows an explanation instead of a blank map.

Two operational details that cost real time if missed:

* **The proxy forwards the page's `Referer`.** Tencent validates a key's domain
  whitelist from it and the Worker has none of its own; without forwarding, every
  call is rejected with `status 110 来源域名未被授权` even though the page that
  made the request is on an authorised domain. Add *every* hostname that serves
  the SPA to the whitelist — `ovmsmate.com` **and** `www.ovmsmate.com`.
* **A new key starts on a trial quota.** Allocate real quota in
  控制台 → 配额管理, or the map dies with `status 121 此key每日调用量已达到上限`
  after a handful of loads.

Reverse geocoding follows the same provider (`services/geocode.ts`): Tencent's
WebService geocoder through the proxy for viewers in China, Nominatim for
everyone else, cached by rounded coordinate so a parked car with a jittering fix
does not quietly burn the daily quota.

Compliance notes: for viewers in China only licensed domestic providers are
used, the SDK's logo and attribution are left untouched, and a Chinese viewer
never silently falls back to OpenStreetMap — a wrong map is worse than no map.

## Charging cost and peak/valley tariffs

`worker/cost.ts` (`computeChargeCost`) is shared by the DO (when a charge closes)
and by read APIs (`enrichChargeCosts`, for rows whose `cost` is still NULL):

* **Location matching precedence:** geofence (lat/lng within `radius_m`) →
  `v.p.location` name match → the only configured location. A location with no
  tariff segments and zero flat rate falls back to a configured peak/valley one.
* **Vehicle-local time:** segments are entered in local time; matching converts
  timestamps with `Intl.DateTimeFormat` in `vehicles.timezone` (default
  `Asia/Shanghai`). The formatter is memoized per timezone (capped cache) —
  constructing one per slice used to blow the outer Worker's 10 ms CPU budget
  when a page of 50 un-priced charges was read.
* **Energy weighting:** energy is weighted by the recorded `charge_points`
  battery power curve (`power_kw`, with `grid_power_kw` only as a fallback),
  scaled to the session's battery-side kWh total, then grouped per rate into
  `cost_breakdown`. The battery side is the basis because the UI shows the
  battery kWh, and the i3's per-phase grid reading can stick at a constant
  value (billing a 13 kWh charge as ~30 kWh). Sessions without a matched
  segment list fall back to `flat_rate`.
* **Stored split:** the Durable Object writes `cost_breakdown` (JSON) alongside
  `cost`; each segment cost is rounded to cents and the total is their sum, so
  the card header always equals the split rows underneath. Rows without a
  stored breakdown are recomputed on read, and their old total is replaced in
  the response so the two can never disagree.

`scripts/backfill-charge-costs.mjs` persists computed costs through the agent
API so it uses exactly the same rules as ingest. A fallback default rate and
currency in the browser are kept in `localStorage` (device-local) for display only.

## What is stored, and what is only shown

Every metric the module publishes reaches the server. The bridge forwards
anything under `ovmsmate/<tenant>/metric/…` (only `notify/*` and `client/*` are
dropped) and the Durable Object merges it into one raw map; there is no
per-metric filter. What differs is **how deeply each value is stored**.

| Tier | Contents | Retention | Written when |
|---|---|---|---|
| Durable Object `state.raw` | merged map of every metric (latest value) | object lifetime | live 10 s / idle 5 min, forced on a session boundary |
| D1 `telemetry_latest` | 26 typed columns **+ `payload`, the whole raw map as JSON** | forever, one row per vehicle | `latestKey` changed or 60 s heartbeat |
| D1 `telemetry_samples` | 36 typed columns, `payload` always NULL | `RAW_RETENTION_DAYS` (14) | `sampleKey` changed or heartbeat (5 min live / 30 min idle) |
| D1 `telemetry_1m` | minute aggregates | `AGG_RETENTION_DAYS` (10 years) | minute rollover or the 5-minute alarm |
| R2 `raw/<vehicleId>/<hour>/<ts>.ndjson` | every metric delta of every batch | no sweep | every batch while live, every 5 min while idle |
| `drives` / `drive_points` / `charges` / `charge_points` | trip and session records | forever | state-machine events |

Because `telemetry_latest.payload` and the R2 archive keep *everything*, no
metric is "display only" in the strict sense. What a metric can lack is **typed
history** — a column it can be charted and queried by.

Typed history exists for two groups; migration `0004_telemetry_extra.sql` added
the second one:

| Group | Columns |
|---|---|
| Original | SoC (display and actual), range, odometer, speed, power, voltage, current, battery / ambient / cabin temperature, charge power, pilot current, lat / lng / elevation, poller mode, awake, data age |
| Added in `0004` | consumption (Wh/km), motor / charger / inverter temperature, SoH, 12 V voltage and current, trip distance, trip consumption, trip energy used, GPS quality, satellite count, cabin intake mode |

Deliberately **not** stored as columns:

* **A place name.** The address on the dashboard is reverse-geocoded in the
  browser, so the server never sees that string. `v.p.location` — the module's
  own "Home" / "Office" label — still rides in `payload`, in the R2 archive, and
  in the start/end location of `drives` and `charges`.
* **Derived state**: freshness, activity, charging phase, lock and door
  verdicts. `worker/status.ts` computes those per request, so improving a rule
  never has to rewrite history.
* **Coordinates without a fix.** With no GNSS lock the snapshot drops
  `v.p.latitude/longitude/altitude/location/gpsspeed/direction` rather than
  carrying a stale pin forward, so those columns are NULL for that window.

Two reading rules for the second group:

* `v.c.temp`, `v.m.temp`, `v.i.temp`, `v.b.soh` and `v.p.gpssq` are *retained*
  metrics on the i3: they keep their last value after the OBD gateway goes
  quiet. Read them next to `poller_mode` / `data_age_s`, or a chart will draw a
  flat line that looks live.
* `consumption_avg` only accumulates while the car is live — parked, the metric
  reads 0 and averaging that in would report a permanent zero. `trip_max` and
  `energy_used_max` are monotonic counters that reset when the trip is cleared,
  so a drop in the series is a reset, not data.

## Write economy and Free-plan budgets

This section exists because getting it wrong **took production ingest down**.
There are two separate Cloudflare quotas, and both are shared across the whole
account and reset daily at **00:00 UTC**:

| Resource | Workers Free daily limit | What eats it here |
|---|---|---|
| **D1 rows written** | **100,000 / day** | `telemetry_samples`, `telemetry_latest`, `telemetry_1m`, `drive_points`, `charge_points`, `vehicles`, session / credential `last_seen_at` |
| **Durable Object SQLite rows written** | **100,000 / day** | `VehicleState` `ctx.storage.put(...)`, `delete(...)`, `setAlarm()` (1 row each) |
| **Durable Object SQLite rows read** | **5,000,000 / day** | `VehicleState` `ctx.storage.get(...)` on cold start |
| **Durable Object requests** | **100,000 / day** | HTTP requests to DO stubs (every `/api/ingest` batch → 1 DO request; every `/latest` → 1 DO request), WebSocket messages, alarm invocations |
| **Worker CPU per invocation** | **10 ms** | PBKDF2 (offloaded to `PasswordHasher` DO), `Intl.DateTimeFormat` construction, per-batch JSON serialization |

Two rules that are easy to miss:

1. **`ctx.storage.put({a, b, c, …})` with multiple keys is billed per key.** The old
   `VehicleState.persist()` wrote 7 keys on *every* ingest batch (1–3 `put()` calls
   per batch, each carrying the full `archive` array that grew to 2,000 rows). That
   is **300k–1.8M DO rows written per day** for one car against a 100k ceiling. When
   it ran out at **20:42:47 Beijing on 2026-12-28**, every ingest and WebSocket
   request failed with `Error: Exceeded allowed rows read or written in Durable
   Objects free tier.` (surfaced by the outer Worker as HTTP 500; `cpuTime` on
   those calls was 1–3 ms). The bridge retried forever, its retry queue overflowed
   and it dropped batches. The DO row-write quota does not fix itself until reset.

2. **A locked i3's batches carry no new car information.** With the car asleep the
   module can only get fresh readings from the OBD gateway roughly every half
   hour. Storage is therefore split into **live** (`isLive(snap)`) and **idle**
   regimes, and only *heartbeats* are throttled — a real change is written at once.

### How it works now (`worker/vehicle-state.ts`, `worker/ingest.ts`, `worker/auth.ts`)

| What | Live (`isLive`) | Idle (locked / asleep) |
|---|---|---|
| DO `state` key persistence (`meta`, `raw`, `trip`, `bucket`, `gate`, `pending` in **one key**) | at most every **10 s** | at most every **5 min** |
| Immediate DO persist (`force`) | drive/charge start or finish, **or** `pending` non-empty after a failed D1 write | same |
| `telemetry_samples` write | `sampleKey` changed **or** 5-min heartbeat | `sampleKey` changed **or** **30-min** heartbeat |
| `telemetry_latest` upsert | `latestKey` changed **or** 60-s heartbeat | same |
| R2 raw archive append | every batch (flushed every 200 rows or on alarm) | **every 5 min** |
| WebSocket broadcast | when `latestKey` changes (plus a 1-min minimum frame so `ts` doesn't look frozen) | same |

Other load-bearing details:

* **`archive` is in memory only, never in DO storage.** It is flushed to R2
  (NDJSON under `raw/<vehicleId>/<hour>/<firstTs>.ndjson`) at 200 rows, when the
  minute rolls over via the alarm, or when the last batch of a quiet car is
  flushed by the alarm. Eviction can lose at most 200 buffered raw deltas (the
  same data is in D1 at coarser resolution). Keying by timestamp rather than a
  persisted counter avoids overwriting objects after eviction.
* **Alarm is bootstrapped in `load()`** (once per object via `getAlarm()` /
  `setAlarm()`), runs every **5 min** (`ALARM_INTERVAL_MS`), flushes retained D1
  `pending` events, the finished minute bucket and the R2 archive. Previously
  `setAlarm()` only existed inside `alarm()`, so it never started.
* **State storage is one key (`state`).** Cold-start `load()` reads one key, not
  seven. It has a one-time migration path: if `state` is absent it reads the old
  7 keys, persists `state`, deletes the old keys and flushes any old buffered
  `archive` to R2 before finishing.
* **`flushPending()` persists only on failure.** A D1 event that landed is already
  in D1; an event retained on failure is saved to DO storage immediately so it
  survives eviction instead of leaving an orphan `complete=0` drive/charge.
* **`sampleKey` only contains columns `telemetry_samples` actually stores.**
  Every entry is quantised (see `QUANTUM`), and the fields that would defeat
  elision are left out:
  * `elevationM` — measured on a *parked* car, GNSS altitude wanders across
    6.5–20.5 m (14 m span). A 2 m quantum put it in **8 buckets** and defeated
    elision completely (8,928 rows/day for a parked car). `step()` still computes
    drive elevation gain/loss at full precision.
  * `current12v`, `gpsSq`, `satCount`, `cabinIntake`, `tripConsumptionWhKm` —
    stored since migration `0004`, but all wobble on a parked car. They ride
    along on rows some other field already earned instead of earning rows of
    their own.
  * `voltage12v` is now watched at a coarse **0.5 V** (it gained a
    `telemetry_samples` column in `0004`). The rail idles at 12.67–12.75 V, so
    anything finer straddles the idle value; `latestKey` watches the same field
    at whole volts for the same reason.
  * The seven second-tier fields that *are* watched — `soh`, `tempMotor`,
    `tempCharger`, `tempInverter`, `consumptionWhKm`, `tripKm`, `energyUsedKwh` —
    are either slow or only move while the car is already earning rows, so they
    cannot raise a parked car's write rate.
* **Remaining sharp edge:** the `vehicles.odometer_km` update gate
  (`gate.lastOdoKm`) uses exact float inequality, so if the module ever reports
  fractional float jitter on the odometer it can write an extra row per batch.

Measured after the fix on the live parked car: **zero** `telemetry_samples` rows
written over 3.7 minutes between heartbeats (down from one every 3 s), and
`telemetry_latest` back on its 60 s heartbeat. Expected daily usage parked:

| Metric | Before | Now (parked, 1 browser tab) | Free daily limit |
|---|---|---|---|
| D1 rows written | ~100k+ (quota exhausted) | **~4,500** | 100,000 |
| DO rows written | 300k–1.8M (quota exhausted) | **~870** | 100,000 |
| DO requests | ~86k ingest + `/latest` | **~28.8k** ingest (3 s bridge flush) + `/latest` | 100,000 |

What is **never** thinned: the state machine `step()` and minute bucket
`updateBucket()` see every batch, so drive/charge boundaries, energy integration
and `telemetry_1m` aggregates are unchanged.

Bridge/endpoint settings that keep this budget (already applied on the production host):
`/api/ingest` updates `vehicle_credentials.last_seen_at` at most **once per 60 s**
per tenant; `getSession()` updates `sessions.last_seen_at` at most **once per 15 min**
per session (stateless: checked against the DB value read in the same query, not
in-memory, so multiple isolates stay correct).

## Agent API (`/api/v1`)

Settings → **API Token（智能体接入）** mints a personal token `ovms_<random>`.
Only its SHA-256 is stored, in **KV** (so token auth keeps working even if D1's
daily write quota is spent). Tokens are read-only, scoped to the owner's
`user_id`, require a verified email and active account, and support up to 10 per
user.

```bash
curl -H "Authorization: Bearer $OVMSMATE_TOKEN" https://ovmsmate.com/api/v1
curl -H "Authorization: Bearer $OVMSMATE_TOKEN" \
  https://ovmsmate.com/api/v1/vehicles/<id>/status
```

| Endpoint | Returns |
|---|---|
| `GET /api/v1` | Self-describing endpoint index |
| `GET /api/v1/me` | Token owner and scopes |
| `GET /api/v1/vehicles` | Vehicles owned by the token owner, with last-known headline values |
| `GET /api/v1/vehicles/:id` | One vehicle and its MQTT connection state |
| `GET /api/v1/vehicles/:id/status` | Server-derived status: activity, freshness, lock, doors, charging |
| `GET /api/v1/vehicles/:id/metrics` | Full raw OVMS metric map with parsed values (`?prefix=`) |
| `GET /api/v1/vehicles/:id/telemetry` | Time series (`?from=&to=&resolution=1m\|raw&limit=`) |
| `GET /api/v1/vehicles/:id/drives` | Drive log (`?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=&offset=`) |
| `GET /api/v1/vehicles/:id/drives/:driveId/points` | Drive trajectory (`?max=`) |
| `GET /api/v1/vehicles/:id/charges` | Charge sessions incl. cost and `cost_breakdown` |
| `GET /api/v1/vehicles/:id/charges/:chargeId/points` | Charge power curve |
| `GET /api/v1/vehicles/:id/summary` | Lifetime aggregates |
| `GET /api/v1/tariffs` | Charging locations and peak/valley segments |

A WorkBuddy skill (`ovmsmate`) uses this same API.

`/telemetry` returns **typed columns only**. Since migration `0004` those include
consumption, motor / charger / inverter temperature, SoH, 12 V voltage and
current, trip distance / consumption / energy, GPS quality, satellite count and
cabin intake mode — see [What is stored, and what is only
shown](#what-is-stored-and-what-is-only-shown). Anything outside the typed
columns is reachable only through `/metrics`, which carries the *current* value
of every metric; the R2 raw archive has no endpoint at all.

## Closed beta and authentication

Registration is open, but an account grants no data access by itself:

1. Register and sign in. Unverified accounts can sign in and submit a beta
   application, but data endpoints return `403 email_not_verified`.
2. Submit a beta application (car, module, contact).
3. An admin approves in the **Review** tab. If the applicant's email is still
   unverified, approval issues a one-time verification link to hand over.
4. Add a vehicle and paste the generated OVMS commands into the module console.

Auth details:

* Passwords are PBKDF2-HMAC-SHA256 with a server-side `PASSWORD_PEPPER`.
  `PASSWORD_ITERATIONS` is **100,000** — Workers WebCrypto rejects iteration
  counts above 100,000 on *all* plans, so 600k is not reachable with PBKDF2.
  Hash/verify runs inside the `PasswordHasher` DO (~8 ms CPU) so the outer
  Worker's 10 ms budget is spent on I/O waiting for the stub.
* Session cookie `__Host-ovmsmate_session` (14 days, `Secure`, `HttpOnly`,
  `SameSite=Lax`). State-changing requests require `X-Requested-With: ovmsmate`.
* When D1 session writes fail, `login` falls back to a signed stateless cookie
  (2 h TTL, HKDF-derived from `DATA_KEY`) so users are not locked out by an
  exhausted D1 write quota.
* Rate limiting (KV) and progressive lockout on failed logins.
* Admins are listed in the `ADMIN_EMAILS` var (`dicsonpan@gmail.com` by default) —
  deliberately not a DB column.

## Setting up the module

Adding a vehicle in the UI (Cars tab) generates MQTT credentials, queues the
tenant creation for the bridge, and produces a block of OVMS commands. Paste them
one line at a time into the module's web console or SSH shell:

```
config set server.v3 server mqtt.ovmsmate.com
config set server.v3 port 18884
config set server.v3 tls no
config set server.v3 user <generated username>
config set server.v3 password <generated password>
config set server.v3 topic.prefix ovmsmate/<tenant>/
config set server.v3 updatetime.on 3
config set server.v3 updatetime.charging 10
config set server.v3 updatetime.awake 30
config set server.v3 updatetime.idle 600
config set server.v3 updatetime.immediately yes
config set server.v3 metrics.immediately v.p.speed,v.b.power,…
server v3 start
```

(Exact `metrics.immediately` list is `IMMEDIATE_METRICS` in `worker/metrics.ts`.)

Things that cost time if you get them wrong:

* `config set server.v3 password <pw>` is the parameter-group form used by the
  module UI generator; don't mix it with slash paths from other OVMS setups.
* `updatetime.keepalive` defaults to 1740 s — the broker's `max_keepalive` must be
  at least that high or the module gets disconnected right after connecting.
* The generated `metrics.immediately` list must include **`v.p.gpslock`**, plus
  `v.d.*` and `v.e.locked` for lock/door badges.
* Vehicle `id` in OVMS stays as-is (it is only the MQTT client id).
* Endpoint host/port/TLS come from Worker vars `MQTT_PUBLIC_HOST` (`mqtt.ovmsmate.com`),
  `MQTT_PUBLIC_PORT` (`18884`) and `MQTT_PUBLIC_TLS` (`"false"`).

## Client setup and building

### Android (`android/`, Capacitor 8)

* Package `com.ovmsmate.app`, `minSdkVersion` 24, `compileSdkVersion` /
  `targetSdkVersion` 36, Java 21 build toolchain, Capacitor 8.7.2 (plugins:
  App, Clipboard, Network, Share, SplashScreen, StatusBar).
* **Deliberate architecture choice:** `capacitor.config.ts` sets `server.url` to
  `https://ovmsmate.com` and `allowNavigation` to `ovmsmate.com`, `www.ovmsmate.com`,
  `api.ovmsmate.com`. The WebView's document origin is the production site itself,
  so the `__Host-` cookie, relative `/api/*`, CSRF header and `wss://` stream work
  with zero backend or CORS changes. Trade-off: it is an online shell with no
  offline business data. Do not override via `CAP_SERVER_URL` in release builds.
* `MainActivity.java` adds hardware-back navigation through WebView history and a
  red offline banner (`ConnectivityManager` callback; reloads when network
  returns). `usesCleartextTraffic="false"`. Only permission: `INTERNET`.
* Icons/launch screens use the `brand/` mark; `onDestroy()` must stay `public`
  to match Capacitor 8's `BridgeActivity.onDestroy()` (fixed in CI).

Build via GitHub Actions (no local Android Studio needed):

1. Push to `main` (changes to `android/**`, `capacitor.config.ts`, SPA files trigger
   it automatically) or run Actions → **Build Android shell (cloud, no local
   Android SDK needed)** manually (`workflow_dispatch`).
2. The workflow (`ubuntu-latest`, Node 22, Temurin JDK 21) installs
   `platforms;android-36` on the preinstalled SDK, runs `npm ci`, `npm run build`,
   `npm run cap:sync`, `npm run guard:shells`, then `./gradlew assembleDebug`.
3. Download artifact **`ovms-mate-android-debug`** → `app-debug.apk`
   (~4.5 MB, debug-signed, ready to sideload). `dist/` is gitignored; APK binaries
   are not committed to git.

Build locally (requires JDK 21 + Android SDK 36):
`npm run cap:build:android` (runs `cap sync` + `assembleDebug`). CI is verified
passing; the workflow file lives on the default branch `main` and pushing changes
to `.github/workflows/` requires a PAT with `workflow` scope.

### HarmonyOS NEXT (`harmony/`, ArkTS Stage model)

* `bundleName` `com.ovmsmate.app`, `versionName` `1.0.0`, device types `phone` and
  `tablet`, permissions `ohos.permission.INTERNET` and `ohos.permission.GET_NETWORK_INFO`.
* **ArkWeb origin is `https://ovmsmate.com`** (`Index.ets` `APP_ORIGIN`), with
  `javaScriptAccess(true)`, `domStorageAccess(true)`, `geolocationAccess(false)`,
  `mixedMode(MixedMode.None)`. Includes a loading progress bar, an offline banner,
  a retry screen only when the **main frame** errors (`event.request.isMainFrame()`),
  and back handling via `controller.accessBackward()`.
* `EntryAbility.ets` uses non-immersive window layout with background and
  status/navigation bar colours set to `#0F172A` so light-mode gesture bars don't
  show a white strip.
* **Toolchain version in the repo:** `compatibleSdkVersion` and `targetSdkVersion`
  are `"6.1.0(23)"` and `modelVersion` is `"6.1.1"` — pinned for Huawei Cloud
  DevSpace 26.0.0 (DevEco 6.x). For a local DevEco targeting HarmonyOS NEXT API 12,
  set `compatibleSdkVersion` back to `"12"`. `harmony/build-profile.json5` keeps
  `signingConfigs` empty; never commit `.p12`/`.cer`/`.p7b` (already in
  `harmony/.gitignore`).
* `harmony/hvigor/hvigor-config.json5` is **source** — keep it tracked in git (do
  not re-add `harmony/hvigor/` to `.gitignore`).

Build in Huawei Cloud DevSpace (no local DevEco Studio):

1. 华为云「鸿蒙开发实践中心」→ 作业中心 → 项目管理 → 新建项目 → 「体验版」（免费 3 小时，免 AK/SK）。
   Fill in: 名称 `OVMS Mate`, 本地工作目录 `ovms-mate-harmony`, 技术模板 **空项目**,
   Git 仓库地址 **留空**（SSH 回写用）, 案例公仓地址
   `https://github.com/dicsonpan/OVMS-Mate.git`.
2. Inside the environment:

   ```bash
   cd harmony
   export PATH="$HOME/command-line-tools/bin:$PATH"
   export DEVECO_SDK_HOME="$HOME/command-line-tools/sdk"
   ohpm install --all
   hvigorw assembleHap --mode module -p module=entry -p product=default --no-daemon
   ```

3. Output: `entry/build/default/outputs/default/entry-default-unsigned.hap`.
   **Unsigned HAPs cannot be installed on a real device.** Sign with a Huawei
   developer debug/release certificate and profile in DevEco Studio (or
   `hap-sign-tool.jar`). See `docs/SHELLS_ANDROID_HARMONY.md` for the full walk-through.

### WeChat mini program (`ovmsmate/`)

Native mini program (WXML/WXSS/JS, no framework build step), AppID
`wx36ea0c8fd970d126`, `urlCheck: true`.

* **Uses `/api/v1` Bearer tokens, not cookies.** WebSocket and cookie session are
  browser-only. Open the **我的 (Profile)** tab, paste an `ovms_…` token minted on
  the web Settings page (supports clipboard paste and a "test connection" button),
  and optionally change the API base (defaults to `https://ovmsmate.com`). The
  token and base are stored via `wx.setStorageSync`.
* **Four pages** (tab labels in parentheses, navigation-bar titles after the colon):
  * `pages/index` (**车辆** tab; 车辆状态): vehicle picker, server-derived activity badge,
    freshness indicator, SoC / range / speed / power / odometer cards and
    lock/door/charge flags. Loads on `onShow` and pull-down refresh — **no polling
    timer** (by design, to keep request/DO volume low).
  * `pages/trips` (**记录** tab; 行程与充电): segmented 行程 / 充电 list, latest 50 entries.
  * `pages/detail` (记录详情, no tab): metrics summary (distance/duration/kWh/efficiency or
    grid/battery kWh/cost) plus a simple CSS bar curve (up to 40 bars of speed or
    grid/power). **Does not draw a route map yet.**
  * `pages/profile` (**我的** tab; 我的): token & API base configuration, connection
    test, account summary (vehicles, drives, charges, km, total cost).

Run it:

1. Open WeChat DevTools → 导入项目 → select the **`ovmsmate/` directory** (not the
   repo root). `project.config.json` is committed with `appid` set;
   `project.private.config.json` and `ovmsmate/.workbuddy/` are gitignored local
   files.
2. Because `urlCheck` is `true`, add **`https://ovmsmate.com`** to the mini
   program's **request 合法域名** whitelist in 微信公众平台 → 开发管理 → 开发设置
   (or temporarily enable 不校验合法域名 in DevTools for local debugging only).
   The AppID must belong to an account you can manage; with no AppID permission you
   can use DevTools' 测试号 mode.
3. Mint a token on `https://ovmsmate.com` (Settings → **API Token（智能体接入）**), paste it in
   我的 → 保存配置, and pull to refresh on 车辆.

### Static shell security gate

`npm run guard:shells` runs `scripts/check-shell-origins.mjs` (19 checks): it fails
if Capacitor's `server.url` drifts from `https://ovmsmate.com`, if mixed content or
cleartext traffic is enabled, if HarmonyOS `APP_ORIGIN` changes, or if CORS /
ATS relaxation appears. CI runs it before building the APK.

## Deploying the backend

### Cloudflare

`wrangler` is not a local `devDependency`; run it via `npx wrangler` (or
`npm i -D wrangler`). Assets come from `./dist`, so run `npm run build` before
`wrangler deploy`.

```bash
npm install
npx wrangler d1 migrations apply ovmsmate --remote
npx wrangler secret put PASSWORD_PEPPER     # 32+ random bytes
npx wrangler secret put DATA_KEY            # base64 of 32 random bytes (AES-256-GCM)
npx wrangler secret put INGEST_HMAC_KEY     # shared with the bridge
npx wrangler secret put TMAP_KEY            # Tencent Location Service key (map for viewers in China)
npm run build && npx wrangler deploy
```

Non-secret config lives in `wrangler.toml`:

* Bindings: D1 `DB` (`ovmsmate`), KV `KV`, R2 `ARCHIVE` (`ovmsmate-archive`),
  Durable Objects `VEHICLE_STATE` (`VehicleState`) and `PASSWORD_HASHER`
  (`PasswordHasher`, migrations tags `v1`/`v2` use `new_sqlite_classes`), Send
  Email `EMAIL`, static assets `ASSETS`
  (`run_worker_first = ["/api/*", "/_TMapService*"]` — the Tencent key proxy has
  to reach the Worker, otherwise the SPA fallback answers it with `index.html`).
* Routes: `api.ovmsmate.com`, `ovmsmate.com`, `www.ovmsmate.com` (custom domains).
* Cron trigger: `17 3 * * *` (03:17 UTC daily) → `scheduled()` deletes
  `telemetry_samples` older than `RAW_RETENTION_DAYS` (14 days), expired
  `auth_tokens` (older than 7 days past expiry), `sessions` (30 days past expiry),
  completed `mqtt_jobs` (30 days), `telemetry_1m` older than
  `AGG_RETENTION_DAYS` (3650 days = 10 years), and `audit_logs` older than 180
  days. The `telemetry_1m` delete runs **per vehicle** (`WHERE vehicle_id = ? AND
  bucket_ms < ?`) rather than as one `WHERE bucket_ms < ?`: the table is keyed
  `(vehicle_id, bucket_ms)`, so only the per-vehicle form can use the primary
  key, and at a ten-year retention the full scan would read millions of rows a
  day against the 5M/day Free ceiling to delete nothing.
* Other vars: `SESSION_TTL_SECONDS` (1209600), `AUTH_TOKEN_TTL_SECONDS` (86400),
  `RAW_RETENTION_DAYS` ("14"), `AGG_RETENTION_DAYS` ("3650"),
  `PASSWORD_ITERATIONS` ("100000"), `ADMIN_EMAILS`, `MQTT_PUBLIC_*`.
* `[limits] cpu_ms` is deliberately absent: Workers Free does not allow raising it.

### Broker host and bridge

A dedicated mosquitto instance (`ovmsmate-mqtt.service`) and the bridge
(`ovmsmate-bridge.service`) run under systemd on the broker host. The bridge is
bundled into one dependency-free CJS file (output is CJS because `mqtt` uses
dynamic `require` of Node built-ins):

```bash
cd bridge && npm install && node build.mjs
# copy dist/bridge.cjs to /opt/ovmsmate/bridge/bridge.cjs, then:
systemctl restart ovmsmate-bridge
```

Environment is `/etc/ovmsmate/bridge.env` (`EnvironmentFile=` in the unit):

| Variable | Default / production value | Purpose |
|---|---|---|
| `MQTT_BRIDGE_USER`, `MQTT_BRIDGE_PASS` | required (secret) | MQTT bridge login on the local broker |
| `API_BASE` | required (`https://api.ovmsmate.com`) | Worker ingest/provisioning base URL |
| `INGEST_HMAC_KEY` | required (secret) | HMAC key shared with the Worker |
| `BROKER_URL`, `BROKER_CA_FILE` | `mqtts://127.0.0.1:18883`, CA path | Broker connection |
| `PASSWD_FILE`, `MOSQUITTO_PASSWD`, `RELOAD_CMD` | mosquitto passwd path etc. | Applying tenant create/delete jobs |
| `FLUSH_INTERVAL_MS` | default `1000` in code; **3000 in production** | Flush cadence; raising it directly cuts DO and Worker request counts |
| `REQUEST_TIMEOUT_MS` | `10000` | Per-attempt HTTP timeout |
| `MAX_METRICS_PER_BATCH` | `400` | Cap per tenant batch (server cap is 500/batch, 200 batches/request, 1 MiB body) |
| `MAX_QUEUE_BATCHES` | `2000` | In-memory retry queue cap |
| `JOB_POLL_INTERVAL_MS` | `30000` | Provisioning job poll interval |
| `STATE_FILE` | `/var/lib/ovmsmate-bridge/state.json` | Persists per-tenant monotonic `seq` numbers (mode 0600) |

How ingest failures behave (read this before changing queue settings):

* Requests are HMAC-signed over `${ts}.${body}` (or `${ts}.${pathname}${search}`
  for GET) with timestamp window ±300 s on the Worker. `signedFetch` retries
  **only network errors / timeouts** up to 3 times (500 ms × attempt backoff),
  re-signing each attempt. HTTP responses such as 500 are **not** retried inside
  `signedFetch`.
* On any HTTP failure `flush()` puts the slice (up to 100 batches) back at the
  front of an **in-memory** `retryQueue` and stops for that tick; the next tick
  retries the backlog plus new batches. **Restarting the bridge clears
  `retryQueue`** (only sequence numbers are persisted in `state.json`).
* If `retryQueue` exceeds `maxQueueBatches` (default 2,000), **oldest batches are
  dropped** (`retry queue overflow, dropped oldest batches` in journald). During
  the DO quota outage described above this meant continuous data loss. Run
  `journalctl -u ovmsmate-bridge -f` to watch for `ingest failed` or `overflow`.
* Duplicate batches (same `seq` and `ts` already processed) are acknowledged as
  `duplicate: true`, not errors, so bridge retries after a lost response are safe.

## Known limitations

* **Module → broker traffic is plaintext MQTT (port 18884).** The OVMS module's
  TLS stack rejects every certificate chain tested (Let's Encrypt and ZeroSSL,
  full chain and leaf, RSA and ECDSA, SNI/chain-size/keepalive variations ruled
  out), while `digicert.com` / `amazon.com` work. MQTT passwords cross the public
  internet unencrypted until this is solved; `MQTT_PUBLIC_PORT` / `MQTT_PUBLIC_TLS`
  are ready to flip back to `18883` / `true`. Broker → Worker traffic is HTTPS.
* **Transactional mail does not work on Workers Free.** Cloudflare Email Service
  on the Free plan only delivers to addresses already verified in the Cloudflare
  account. The closed-beta flow works around it with admin-issued verification
  links; password resets still need an admin. `/api/health` exposes
  `emailAvailable` (stored in KV) so the SPA can show an honest banner.
  PBKDF2's 100,000-iteration ceiling is a WebCrypto platform limit, not a Free-plan
  limit — Workers Paid does not raise it.
* **Broker host → Cloudflare path is slow and lossy** (long-haul route to US West;
  per-attempt timeouts occur). Batching and idempotent retries smooth it out, but
  allow for multi-second latency.
* **History resolution and retention.** `telemetry_samples` keeps 14 days;
  `telemetry_1m` keeps 10 years (`AGG_RETENTION_DAYS`) and feeds the history
  charts. Full-resolution raw deltas go to R2 as hourly NDJSON files
  (`raw/<vehicleId>/<hour>/…`), thinned to a 5-minute heartbeat while the car is
  idle, and are never swept. There is no browser UI for browsing R2, and no API
  exposes it — an agent sees the typed columns, not the archive.
* **Default tariff rate / currency is device-local** (`localStorage`) for display
  fallback; stored session costs come from server-side locations/segments.
* **AI insight was removed.** Drives and charges are not sent to any LLM;
  migration `0003_drop_ai_configs.sql` dropped the old `ai_configs` table.
  Analysis goes through the agent API (`/api/v1`) and the WorkBuddy skill.
* **Native shells are online-only and not store-packaged.** Both WebView shells
  need connectivity. Releasing on Chinese Android stores or AppGallery requires
  ICP / APP 备案 (an "overseas app" exemption generally requires an overseas
  entity and overseas-only servers). Release APKs must be signed with your own
  keystore; HAPs need Huawei signing. `capacitor` `server.url` / `allowNavigation`
  are officially documented as not intended for production — accepted here for a
  thin online container and guarded by `npm run guard:shells`.
* **Styling still comes from a CDN.** `index.html` loads Tailwind from
  `cdn.tailwindcss.com`, which is not reliably reachable from inside China. The
  map itself no longer depends on anything overseas (Leaflet's CSS and marker
  icons are bundled, the Tencent path loads nothing from abroad), but the page
  still does — moving Tailwind into the Vite build is the next step for mainland
  users.
* **Server-side copy is Chinese-only.** `error` strings, `freshness.reason` and
  the transactional mail arrive from the Worker as Chinese sentences. The SPA
  localises its own wording around them; turning them into error codes is the
  prerequisite for a fully bilingual product.
* **The Tencent map is not styled yet.** The dark `mapStyleId` has to be
  activated in the Tencent console; until then the default vector base map is
  used, which does not match the dark UI.
* **The China map depends on two console settings.** The domain whitelist must
  cover every hostname that serves the SPA (`ovmsmate.com` **and**
  `www.ovmsmate.com`), and the key needs real quota allocated in 配额管理 — a new
  key's trial quota runs out within a few map loads.
* **WeChat mini program constraints.** It needs a registered mini program AppID
  you control with `https://ovmsmate.com` whitelisted, and a user must paste an
  `ovms_` token (no password login in the mini program). It has no live WebSocket
  and no trajectory map.

## Migrating from the old Supabase deployment

```bash
SUPABASE_URL=... SUPABASE_ANON_KEY=... D1_VEHICLE_ID=<uuid> \
  node scripts/migrate-supabase.mjs --dry-run     # prints row counts first
node scripts/migrate-supabase.mjs --out=./migration-out
for f in migration-out/*.sql; do
  npx wrangler d1 execute ovmsmate --remote --file="$f"
done
```

Drives and charges carry over with routes and power curves. Drive trajectories
are capped at 400 points per legacy drive (the read endpoint already downsamples
to 2,000), telemetry becomes minute aggregates, and only the last 14 days of raw
samples are imported because `telemetry_samples` is swept on a 14-day policy.
Statements use `ON CONFLICT DO NOTHING`, so re-running is safe.
`supabase_schema.sql` is kept only as reference.

## Development

```bash
npm install
npm run dev                                  # Vite dev server (SPA only; Worker routes need `wrangler dev`)
npm run build                                # production SPA bundle into dist/ (needed by wrangler deploy)
npm run guard:shells                         # 19 static origin / transport checks for shells

npx tsc --noEmit                             # frontend types
npx tsc -p tsconfig.worker.json --noEmit     # Worker + Durable Object types
(cd bridge && npx tsc -p tsconfig.json --noEmit)  # bridge types (requires bridge/node_modules)
node bridge/build.mjs                        # bundle bridge to bridge/dist/bridge.cjs
```

Notes for contributors:

* Local web + API dev needs `wrangler dev` (bindings in `wrangler.toml`) or
  serving `dist/` with API proxied to a running Worker, since `vite dev` alone
  serves only static assets.
* Do not commit `.env` files, API tokens, keystore/signing files, `analysis/`
  exports (contain real coordinates and driving history), or `project.private.config.json`.
* When editing in a directory synced by an external file-sync tool, verify
  `git diff` / file sizes before `wrangler deploy` — sync conflict handling can
  truncate or rename `.ts` files mid-edit.

## License

MIT.
