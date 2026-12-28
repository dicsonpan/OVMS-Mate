# OVMS Mate

<div align="center">

<img src="https://img.shields.io/badge/OVMS-Mate-blue?style=for-the-badge&logo=electric-vehicle&logoColor=white" alt="OVMS Mate Logo" />

<br/>

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![React](https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB)
![MQTT](https://img.shields.io/badge/MQTT-3C5280?style=for-the-badge&logo=eclipse-mosquitto&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)

**A TeslaMate-inspired monitoring dashboard for [OVMS](https://www.openvehicles.com/), built for the BMW i3.**

</div>

---

## What this is

OVMS Mate reads the metrics an OVMS module publishes, works out when you were
driving and when you were charging, and shows the result: live status, a map,
a drive log with routes and efficiency, and a charging history with cost.

It is tuned for the **BMW i3**, which has a peculiarity that shapes the whole
design: the car stops answering on the OBD-II port a few seconds after it is
locked, and the i3 module then stops polling entirely. Data therefore arrives in
bursts, and a metric can be *defined but hours old*. Rather than hide that, the
dashboard states it — see [Freshness](#freshness).

## Architecture

The module speaks OVMS's native **V3 protocol** (MQTT). Everything else is
Cloudflare.

```mermaid
graph LR
    Car["OVMS module<br/>(in the car)"] -- "MQTT V3" --> Broker["mosquitto<br/>mqtt.ovmsmate.com"]
    Broker -- "subscribe ovmsmate/#" --> Bridge["bridge<br/>(Node, next to broker)"]
    Bridge -- "HTTPS + HMAC" --> Worker["Cloudflare Worker<br/>api.ovmsmate.com"]
    Worker --> DO["Durable Object<br/>VehicleState (per car)"]
    DO --> D1[("D1<br/>SQLite")]
    DO --> R2[("R2<br/>raw archive")]
    DO -- "WebSocket" --> SPA["React SPA<br/>(served by the same Worker)"]
```

Why this shape:

* **The module cannot do HTTPS well.** Measured on firmware 3.3.006: a plaintext
  HTTP request takes ~500 ms, an HTTPS one 10–16 s every time, because the TLS
  handshake dominates. High-frequency HTTPS push is not viable. MQTT is a
  long-lived connection that pays the handshake once.
* **The module has no crypto API.** Its JavaScript engine exposes no hashing or
  encryption, and pure-JS AES is far too slow — so "plaintext HTTP with
  application-layer encryption" is out.
* **The drive/charge state machine must see every update in order.** A Durable
  Object per vehicle gives single-threaded serialisation, co-located state, and
  WebSocket fan-out to browsers in one place.
* **The broker host never needs an inbound admin port.** The bridge polls
  Cloudflare for tenant provisioning work over the same outbound HTTPS channel
  it already uses for ingest.

### Repository layout

| Path | What it is |
|---|---|
| `worker/` | The Cloudflare Worker: API, auth, ingest, trip detection, the `VehicleState` Durable Object |
| `worker/status.ts` | Single source of truth for activity, lock/door/charging/freshness derivation |
| `worker/api-v1.ts` | Read-only, token-authenticated agent API (`/api/v1/*`) |
| `worker/tokens.ts` | Personal access tokens (SHA-256 at rest, revocable, stored in KV) |
| `worker/cost.ts` | Peak/valley tariff cost, shared by ingest and read APIs |
| `bridge/` | Node service that runs next to the broker: batches metrics to the Worker, applies provisioning jobs |
| `services/` | Frontend data layer: typed API client, adapters, session context |
| `components/` | React UI |
| `migrations/` | D1 schema (`0001_init.sql`, `0002_beta_access.sql`) |
| `scripts/migrate-supabase.mjs` | One-off import of the legacy Supabase data |
| `scripts/backfill-charge-costs.mjs` | Re-runnable backfill of `charges.cost` via the agent API |
| `supabase_schema.sql` | The retired schema, kept only as a migration reference |

## Freshness

The i3's OBD-II gateway sleeps when the car is locked. `xi3.s.pollermode` says
what the module can currently see:

| Mode | Meaning |
|---|---|
| 0 | Car asleep, no OBD-II traffic |
| 1 | OBD-II awake, traffic seen |
| 2 | Ready to drive or driving |
| 3 | Charging |

When the mode is 0 the dashboard shows the last known values behind an explicit
"数据已过期" banner and labels derived badges "最后已知", instead of presenting
them as live.

One trap worth knowing about: `xi3.s.age` ("minutes since we last got data") is
a **retained** metric. The module publishes `0Min` and then stops updating it,
so a snapshot taken an hour after the car fell asleep still reports an age of
zero. The API therefore reports the age as *unknown* whenever the car is not
live, rather than repeating a number that has stopped advancing.

## Vehicle status

Lock, door and charging badges are **derived on the server** in
`worker/status.ts`, then shipped on the WebSocket frame, `/api/vehicles/:id/latest`
and `/api/v1/vehicles/:id/status`. The browser no longer guesses.

The reason this matters: OVMS publishes only *changed* metrics and the i3 module
does not clear the generic `v.c.charging` / `v.c.state` metrics. On the live car
those stayed at `yes` / `charging` for six hours after the cable was unplugged,
while `xi3.v.c.chargeplugstatus=Not connected`, `pilotsignal=0A`,
`v.b.power=0kW` and `pollermode=1`. That stale flag opened a charge session
which never closed. Charging now requires live data plus physical evidence:
`xi3.s.pollermode == 3`, AC/DC phase power, negative `v.b.power`, pilot signal
or DC contactor state. `v.c.charging` is ignored entirely.

Locks and doors are tri-state (`true` / `false` / never published) and are
labelled "最后已知" whenever the car is asleep. `v.d.*`, `v.e.locked` and the
`xi3.v.c.*` family were added to `server.v3 metrics.immediately` so a change
is pushed at once instead of waiting for the next scheduled update.

## Charging cost and peak/valley tariffs

`computeCost()` in the `VehicleState` Durable Object now:

* matches a charging location by geofence, then by `v.p.location` name, then
  by the only configured location (previously geofence only, so with NULL
  coordinates on every location the cost column stayed empty);
* converts session timestamps to **vehicle-local** time via
  `Intl.DateTimeFormat` before looking up tariff segments (previously
  `getUTCHours()`, eight hours off in Asia/Shanghai);
* weights the energy split by the recorded `charge_points` power curve, grid
  side preferred, scaled to the session's integrated total (previously energy
  was spread uniformly over wall-clock time).

The per-rate split is recomputed for display from the charge's power curve and
shown on each session card. The browser's cost calculator only exists as a
fallback for legacy rows that have no server-computed cost. When the D1 write
quota is available, `scripts/backfill-charge-costs.mjs` persists the same
numbers into `charges.cost` (it calls `/api/v1/charges` rather than
reimplementing the tariff logic, so it cannot drift from ingest).

**D1 outages do not lose trip finalisation.** The Durable Object persists the
state-machine verdict before attempting D1, keeps the most recent 20
drive/charge events in a retry queue, and flushes them on the next batch, on a
duplicate/retried batch, and on the alarm. Previously a failed write threw out
of ingest, the retry was acknowledged as a duplicate, and a finished charge
left an orphan `complete=0` row forever.

## Agent API

Settings → **API Token（智能体接入）** mints a personal token `ovms_<random>`;
only its SHA-256 is stored (in KV, so auth keeps working when the D1 Free
write quota is exhausted) and it is shown once. Use it with the WorkBuddy
`ovmsmate` skill (or curl / a notebook):

```bash
curl -H "Authorization: Bearer $OVMSMATE_TOKEN" https://ovmsmate.com/api/v1
curl -H "Authorization: Bearer $OVMSMATE_TOKEN" \
  https://ovmsmate.com/api/v1/vehicles/<id>/status
```

`GET /api/v1` is a self-describing endpoint index: `me`, `vehicles`, `status`,
`metrics` (full raw OVMS metric map with parsed values), `telemetry`, `drives`,
`charges`, their point curves, `summary`, and `tariffs`. The surface is
read-only and every query is scoped by the token owner's `user_id`.

## Position

A position is only reported when the module says it has a GNSS fix
(`v.p.gpslock`). That gate is not paranoia: the module leaves its last
coordinates in the metric table after the receiver loses lock, and because OVMS
only publishes *changed* metrics, a carried-forward coordinate would otherwise
be rebroadcast forever and drawn as the car's current location.

The failure mode is easy to hit. On this car `location status` reported
`0.000000,0.000000 (without GPS lock)` while `v.p.latitude` still held a
plausible-looking Shanghai coordinate — so the dashboard showed a confident map
pin for a position the module could not see. With no fix the API now returns
`null` coordinates and `freshness.gpsFix: false`, and the UI says so instead of
drawing a pin.

Note that the module omits `v.p.gpslock` entirely when it cannot see any
satellites, so an absent metric is treated as "no fix" rather than "unknown".
`v.p.gpslock` and `v.p.satcount` are in `IMMEDIATE_METRICS` so a fix arriving
or dropping is pushed at once rather than waiting for the next scheduled update.

## Closed beta

Registration is open, but an account grants nothing on its own: minting MQTT
credentials is gated behind a human review.

1. Register and sign in. (Unverified accounts can sign in — see the mail note
   below — but every data endpoint returns `403 email_not_verified`.)
2. Submit a beta application with your car, module and a contact method.
3. An administrator approves it in the **Review** tab. If your address is still
   unverified, approving returns a one-time verification link to hand over.
4. Add a vehicle, copy the generated OVMS commands into the module console, and
   data starts flowing.

Administrators are listed in the `ADMIN_EMAILS` Worker variable — deliberately
not a database column, so the role cannot be escalated into by editing a row.

## Setting up the module

Adding a vehicle in the UI generates a block of commands. Paste them into the
module's web console or SSH shell one line at a time:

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
config set server.v3 metrics.immediately v.p.speed,v.b.power,...
server v3 start
```

Three things that cost time if you get them wrong:

* The V3 password lives at **`password/server.v3`**, not `server.v3 password`.
* `updatetime.keepalive` defaults to 1740 s, so the broker's `max_keepalive`
  must be at least that or the module is disconnected right after connecting.
* The generated `metrics.immediately` list must include **`v.p.gpslock`**.
  Without it the position gate has nothing to read: a fix that arrives or drops
  is not pushed until the next scheduled update, so the dashboard keeps showing
  the previous answer. See [Position](#position).

## Deploying

### Cloudflare

```bash
npm install
npx wrangler d1 migrations apply ovmsmate --remote
npx wrangler secret put PASSWORD_PEPPER     # 32+ random bytes
npx wrangler secret put DATA_KEY            # base64 of 32 random bytes
npx wrangler secret put INGEST_HMAC_KEY     # shared with the bridge
npm run build && npx wrangler deploy
```

`wrangler.toml` holds the bindings and the non-secret configuration:
`ADMIN_EMAILS`, `PASSWORD_ITERATIONS`, and `MQTT_PUBLIC_HOST` / `_PORT` / `_TLS`
— the last three exist so the endpoint handed to modules can be switched between
clear text and TLS without a code change.

### Broker host

A dedicated mosquitto instance plus the bridge, both under systemd. The bridge
is bundled to a single dependency-free file:

```bash
cd bridge && npm install && node build.mjs
# copy dist/bridge.cjs to /opt/ovmsmate/bridge/, then:
systemctl restart ovmsmate-bridge
```

Its environment (`/etc/ovmsmate/bridge.env`) supplies `MQTT_BRIDGE_USER`,
`MQTT_BRIDGE_PASS`, `API_BASE`, `INGEST_HMAC_KEY` and the paths to the mosquitto
password file. Tenant credentials are created and deleted by the bridge from
jobs the Worker queues, so no admin port is exposed.

The bridge retries every request three times with a short per-attempt timeout
and re-signs each attempt, because the broker host reaches Cloudflare over a
long, lossy path (terminated in LAX; roughly one request in five times out).
Ingest is idempotent, so a retry of a batch that already landed is recognised as
a duplicate rather than rejected.

## Known limitations

**The module cannot connect to our broker over TLS.** Its TLS stack rejects
every certificate chain we can issue — Let's Encrypt and ZeroSSL were both
tried, with and without a self-signed root appended, at full chain and at leaf
only. RSA versus ECDSA, chain size, SNI and keepalive were each ruled out by
measurement; the module reaches `digicert.com` and `amazon.com` fine. The
internal test therefore runs over **clear text on port 18884**, which means MQTT
passwords cross the public internet unencrypted. Credentials will be rotated
before the service opens.

**Transactional mail does not work on the Workers Free plan.** Cloudflare only
delivers to addresses already verified in the account, so registration and
password-reset mails fail for everyone. The beta flow works around it with
administrator-issued verification links; a password reset still needs an
administrator. Upgrading to Workers Paid fixes both, and also allows
`PASSWORD_ITERATIONS` to go back to the OWASP-recommended 600,000.

**The broker host → Cloudflare path is slow and lossy.** Ingest is batched and
retried, so nothing is lost, but expect a few seconds of latency.

**Historical telemetry is aggregated, not raw.** `telemetry_samples` keeps 14
days; `telemetry_1m` keeps two years. Charts read the minute aggregates.

**Write volume is thinned, not just retained.** The module pushes a batch every
two seconds whether or not anything changed — measured on the live car, 1,490 of
one day's samples landed in a single hour while the car was asleep, every one of
them carrying the same SoC, power and speed. Written naively that is ~88,000 D1
row writes a day per vehicle, which is most of the 100,000 Workers Free ceiling
before storage is even considered.

The Durable Object therefore writes `telemetry_samples` and `telemetry_latest`
only when a quantised fingerprint of what those tables actually store has
changed, or when a heartbeat has elapsed (5 min and 1 min respectively). A
simulated day — 20 h parked, 1 h driving, 3 h charging — drops from 87,840 row
writes to 10,466, an 8.4× reduction.

Three things are deliberately *not* thinned, because they are what the thinning
is trying to protect:

* the drive/charge state machine still sees every batch, so detection, power
  integration and trip boundaries are unchanged;
* `telemetry_1m` still aggregates every batch, so the charts lose nothing;
* the R2 archive still records every metric at full resolution, so nothing is
  irrecoverable.

The per-batch `payload` delta was also dropped from `telemetry_samples`: no API
reads it, and R2 holds the same record at full fidelity.

**Default tariff rate and currency are device-local.** Charging *locations* live
in the database; the fallback rate used when no location matches is kept in
`localStorage`, since the server has nowhere to put a per-user default. The
authoritative per-session cost is nevertheless computed on the server from the
matched location's segments, the vehicle timezone and the power curve.

**AI insight was removed.** Drive logs no longer call an LLM and settings no
longer hold a provider key; the unused `ai_configs` table is left in place
rather than forcing a write-quota-consuming migration. Data analysis is
expected to happen through the agent API instead.

## Migrating from the old Supabase deployment

```bash
SUPABASE_URL=... SUPABASE_ANON_KEY=... D1_VEHICLE_ID=<uuid> \
  node scripts/migrate-supabase.mjs --dry-run     # prints row counts first
node scripts/migrate-supabase.mjs --out=./migration-out
for f in migration-out/*.sql; do
  npx wrangler d1 execute ovmsmate --remote --file="$f"
done
```

Drives and charges carry over with their routes and power curves. Drive
trajectories are capped at 400 points each (the read endpoint already downsamples
to 2,000, and some legacy drives carried 70,000), telemetry becomes minute
aggregates, and only the last 14 days of raw samples are imported because that
table is swept on a 14-day retention policy. Every statement is
`ON CONFLICT DO NOTHING`, so re-running is safe.

## Development

```bash
npm install
npm run dev                 # Vite dev server
npx tsc --noEmit            # frontend types
npx tsc -p tsconfig.worker.json --noEmit
cd bridge && npx tsc -p tsconfig.json --noEmit
```

## License

Distributed under the MIT License.
