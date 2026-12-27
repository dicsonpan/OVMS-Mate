/**
 * OVMS Mate bridge.
 *
 * Runs next to the MQTT broker and does two jobs:
 *
 *  1. Ingest: subscribes to `ovmsmate/#`, accumulates the metric deltas the
 *     OVMS modules publish, and POSTs them to Cloudflare in batches signed with
 *     an HMAC. Batching matters: a module pushes a handful of changed metrics
 *     every few seconds, and one HTTPS request per metric would be wasteful.
 *
 *  2. Provisioning: polls Cloudflare for tenant create/delete jobs and applies
 *     them to the mosquitto password file. This is a pull model on purpose --
 *     the broker host only ever needs the one inbound MQTT port.
 *
 * Design notes
 * ------------
 *  * Metrics are only ever *accumulated*, never dropped on a transient
 *    failure: a failed batch goes back on a bounded retry queue.
 *  * `seq` is monotonic per tenant and persisted to disk, so a restart cannot
 *    make the Worker reject every batch as a replay.
 *  * Tenant ids are validated with a strict pattern and commands are run with
 *    execFile (never a shell), so a hostile topic cannot become command
 *    injection.
 */

import { createHmac, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname } from 'node:path';
import mqtt, { type MqttClient } from 'mqtt';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
//  Configuration
// ---------------------------------------------------------------------------

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env var ${name}`);
  return v;
}

const CONFIG = {
  brokerUrl: process.env.BROKER_URL ?? 'mqtts://127.0.0.1:18883',
  brokerUser: required('MQTT_BRIDGE_USER'),
  brokerPass: required('MQTT_BRIDGE_PASS'),
  brokerCaFile: process.env.BROKER_CA_FILE ?? '/opt/ovmsmate/mqtt/certs/chain.pem',
  topicRoot: process.env.TOPIC_ROOT ?? 'ovmsmate',

  apiBase: required('API_BASE'), // https://api.ovmsmate.com
  hmacKey: required('INGEST_HMAC_KEY'),

  passwdFile: process.env.PASSWD_FILE ?? '/opt/ovmsmate/mqtt/config/passwd',
  mosquittoPasswd: process.env.MOSQUITTO_PASSWD ?? '/usr/bin/mosquitto_passwd',
  reloadCmd: process.env.RELOAD_CMD ?? 'systemctl reload ovmsmate-mqtt',

  flushIntervalMs: Number(process.env.FLUSH_INTERVAL_MS ?? 1000),
  maxMetricsPerBatch: Number(process.env.MAX_METRICS_PER_BATCH ?? 400),
  maxQueueBatches: Number(process.env.MAX_QUEUE_BATCHES ?? 2000),
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS ?? 10_000),
  jobPollIntervalMs: Number(process.env.JOB_POLL_INTERVAL_MS ?? 30_000),
  stateFile: process.env.STATE_FILE ?? '/var/lib/ovmsmate-bridge/state.json',
};

const TENANT_RE = /^veh[a-z0-9]{8,40}$/;
const METRIC_RE = /^[A-Za-z0-9._-]{1,128}$/;

// ---------------------------------------------------------------------------
//  Structured logging
// ---------------------------------------------------------------------------

function log(level: 'info' | 'warn' | 'error', msg: string, meta: Record<string, unknown> = {}): void {
  process.stdout.write(
    JSON.stringify({ ts: new Date().toISOString(), level, msg, ...meta }) + '\n',
  );
}

// ---------------------------------------------------------------------------
//  Persistent state (per-tenant sequence numbers)
// ---------------------------------------------------------------------------

interface PersistedState {
  seq: Record<string, number>;
}

let seqByTenant = new Map<string, number>();

async function loadState(): Promise<void> {
  try {
    const raw = await readFile(CONFIG.stateFile, 'utf8');
    const parsed = JSON.parse(raw) as PersistedState;
    seqByTenant = new Map(Object.entries(parsed.seq ?? {}));
    log('info', 'state loaded', { tenants: seqByTenant.size });
  } catch {
    log('info', 'no previous state, starting fresh');
  }
}

async function saveState(): Promise<void> {
  try {
    await mkdir(dirname(CONFIG.stateFile), { recursive: true });
    await writeFile(
      CONFIG.stateFile,
      JSON.stringify({ seq: Object.fromEntries(seqByTenant) } satisfies PersistedState),
      { mode: 0o600 },
    );
  } catch (err) {
    log('warn', 'could not persist state', { err: String(err) });
  }
}

function nextSeq(tenant: string): number {
  const next = (seqByTenant.get(tenant) ?? 0) + 1;
  seqByTenant.set(tenant, next);
  return next;
}

// ---------------------------------------------------------------------------
//  Signed HTTP to the Worker
// ---------------------------------------------------------------------------

function sign(timestamp: number, payload: string): string {
  return createHmac('sha256', CONFIG.hmacKey).update(`${timestamp}.${payload}`).digest('hex');
}

/**
 * The broker host sits in mainland China and reaches Cloudflare via a
 * long-haul path (measured: terminated in LAX, 0.8-4.4 s when it works, and
 * roughly 2 in 5 requests timing out entirely). So every call retries with a
 * short per-attempt timeout rather than waiting out one long one -- a failed
 * attempt is detected quickly and retried while the path is still good.
 *
 * The signature covers the timestamp, so each attempt must be re-signed.
 */
async function signedFetch(
  path: string,
  init: { method: string; body?: string },
  attempts = 3,
): Promise<Response> {
  // GETs sign the path (including query); writes sign the body.
  const payload = init.body ?? path;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const timestamp = Math.floor(Date.now() / 1000);
    try {
      return await fetch(`${CONFIG.apiBase}${path}`, {
        method: init.method,
        headers: {
          'Content-Type': 'application/json',
          'X-OVMSMate-Timestamp': String(timestamp),
          'X-OVMSMate-Signature': sign(timestamp, payload),
        },
        body: init.body,
        signal: AbortSignal.timeout(CONFIG.requestTimeoutMs),
      });
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
//  Ingest batching
// ---------------------------------------------------------------------------

interface Metric {
  n: string;
  v: string;
}

interface Batch {
  tenant: string;
  ts: number;
  seq: number;
  metrics: Metric[];
}

const pending = new Map<string, Map<string, string>>();
const retryQueue: Batch[] = [];
let flushing = false;

function accumulate(tenant: string, metric: string, value: string): void {
  let bucket = pending.get(tenant);
  if (!bucket) {
    bucket = new Map();
    pending.set(tenant, bucket);
  }
  // Later values win: OVMS may publish the same metric twice within a flush
  // window and only the newest is meaningful.
  bucket.set(metric, value);
}

function drainBatches(): Batch[] {
  const batches: Batch[] = [];
  for (const [tenant, bucket] of pending) {
    if (bucket.size === 0) {
      pending.delete(tenant);
      continue;
    }
    const metrics: Metric[] = [];
    for (const [n, v] of bucket) {
      metrics.push({ n, v });
      if (metrics.length >= CONFIG.maxMetricsPerBatch) break;
    }
    // Drop what we took; anything left over ships in the next batch. The
    // bucket itself must survive for that to be true -- clearing the whole map
    // here used to throw the overflow away, which silently lost metrics
    // whenever OVMS pushed more than maxMetricsPerBatch in one window.
    for (const m of metrics) bucket.delete(m.n);
    if (bucket.size === 0) pending.delete(tenant);
    batches.push({ tenant, ts: Date.now(), seq: nextSeq(tenant), metrics });
  }
  return batches;
}

async function flush(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    const fresh = drainBatches();
    if (fresh.length > 0) retryQueue.push(...fresh);

    while (retryQueue.length > 0) {
      // Take a slice so one huge backlog does not become a single giant request.
      const slice = retryQueue.splice(0, 100);
      const body = JSON.stringify({ batches: slice });
      let ok = false;
      try {
        const res = await signedFetch('/api/ingest', { method: 'POST', body });
        if (res.ok) {
          ok = true;
          const json = (await res.json()) as {
            accepted?: number;
            duplicates?: number;
            rejected?: unknown[];
          };
          // A duplicate means our previous attempt actually reached the Worker
          // and was applied before the response was lost. Not an error.
          if (json.duplicates) {
            log('info', 'worker reported duplicate batches', { duplicates: json.duplicates });
          }
          if (json.rejected?.length) {
            log('warn', 'worker rejected some batches', { rejected: json.rejected });
          }
        } else {
          log('warn', 'ingest failed', { status: res.status, body: (await res.text()).slice(0, 300) });
        }
      } catch (err) {
        log('warn', 'ingest request error', { err: String(err) });
      }

      if (!ok) {
        // Put the slice back at the front and stop: retry on the next tick.
        retryQueue.unshift(...slice);
        break;
      }
      await saveState();
    }

    if (retryQueue.length > CONFIG.maxQueueBatches) {
      const dropped = retryQueue.length - CONFIG.maxQueueBatches;
      retryQueue.splice(0, dropped);
      log('error', 'retry queue overflow, dropped oldest batches', { dropped });
    }
  } finally {
    flushing = false;
  }
}

// ---------------------------------------------------------------------------
//  MQTT
// ---------------------------------------------------------------------------

let client: MqttClient | null = null;

function connectMqtt(): void {
  client = mqtt.connect(CONFIG.brokerUrl, {
    username: CONFIG.brokerUser,
    password: CONFIG.brokerPass,
    clientId: `ovmsmate-bridge-${randomUUID().slice(0, 8)}`,
    clean: true,
    reconnectPeriod: 5_000,
    connectTimeout: 20_000,
    keepalive: 30,
    // The broker presents a Let's Encrypt cert; verify it properly even though
    // we are on localhost, so a MITM on the box is still caught.
    rejectUnauthorized: true,
    ca: undefined,
  });

  client.on('connect', () => {
    log('info', 'mqtt connected', { url: CONFIG.brokerUrl });
    client?.subscribe(`${CONFIG.topicRoot}/#`, { qos: 0 }, (err) => {
      if (err) log('error', 'subscribe failed', { err: String(err) });
      else log('info', 'subscribed', { topic: `${CONFIG.topicRoot}/#` });
    });
  });

  client.on('reconnect', () => log('warn', 'mqtt reconnecting'));
  client.on('error', (err) => log('error', 'mqtt error', { err: String(err) }));
  client.on('close', () => log('warn', 'mqtt connection closed'));

  client.on('message', (topic, payload) => {
    try {
      handleMessage(topic, payload.toString('utf8'));
    } catch (err) {
      log('warn', 'bad message', { topic, err: String(err) });
    }
  });
}

function handleMessage(topic: string, payload: string): void {
  // ovmsmate/<tenant>/metric/<path...>
  const parts = topic.split('/');
  if (parts.length < 4) return;
  if (parts[0] !== CONFIG.topicRoot) return;

  const tenant = parts[1];
  if (!TENANT_RE.test(tenant)) return;
  if (parts[2] !== 'metric') return; // notify/* and client/* are not metrics

  // OVMS encodes metric dots as slashes: metric/v/b/soc -> v.b.soc
  const metric = parts.slice(3).join('.');
  if (!METRIC_RE.test(metric)) return;
  if (payload.length > 512) return;

  accumulate(tenant, metric, payload);
}

// ---------------------------------------------------------------------------
//  Broker provisioning
// ---------------------------------------------------------------------------

interface Job {
  id: string;
  action: 'create' | 'delete';
  tenantId: string;
  password?: string;
}

async function reloadBroker(): Promise<void> {
  const [cmd, ...args] = CONFIG.reloadCmd.split(' ');
  await execFileAsync(cmd, args, { timeout: 15_000 });
}

/**
 * Wipes a deleted tenant's retained messages.
 *
 * The broker keeps the last value of every metric forever, so a tenant that
 * goes away would otherwise leave its telemetry sitting in the persistence
 * file and being replayed to us on every reconnect. We enumerate the subtree,
 * then publish an empty retained payload to each topic, which is how MQTT
 * says "forget this".
 *
 * This runs on its own connection rather than the long-lived ingest client.
 * The ingest client already holds `ovmsmate/#`, and a broker is free to treat
 * a second, narrower subscription over the same subtree as already satisfied
 * -- in which case none of the retained messages are re-sent and we would
 * clear almost nothing while believing we had cleaned up.
 *
 * Best effort by design: the credential is already gone, so a failure here
 * leaves stale data behind but cannot leave a working tenant broken.
 */
async function clearRetained(tenant: string): Promise<number> {
  const prefix = `${CONFIG.topicRoot}/${tenant}/`;
  const topics = new Set<string>();

  const sweeper = mqtt.connect(CONFIG.brokerUrl, {
    username: CONFIG.brokerUser,
    password: CONFIG.brokerPass,
    clientId: `ovmsmate-sweep-${randomUUID().slice(0, 8)}`,
    clean: true,
    reconnectPeriod: 0,
    connectTimeout: 15_000,
    keepalive: 30,
    rejectUnauthorized: true,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('sweep connect timeout')), 20_000);
      sweeper.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      sweeper.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    sweeper.on('message', (topic, _payload, packet) => {
      if (packet?.retain && topic.startsWith(prefix)) topics.add(topic);
    });

    await new Promise<void>((resolve) => {
      sweeper.subscribe(`${prefix}#`, { qos: 0 }, () => resolve());
    });
    // Retained messages arrive immediately on subscribe; a short window is
    // plenty and avoids hanging the job on a wedged broker.
    await new Promise((resolve) => setTimeout(resolve, 1500));

    let cleared = 0;
    for (const topic of topics) {
      // QoS 1 on purpose: the callback then fires on PUBACK, which is the only
      // proof the broker actually processed the delete. At QoS 0 the callback
      // fires as soon as the packet is written, and closing the socket right
      // after can lose it -- which is exactly how the first version reported
      // three topics cleared while all three stayed put.
      const ok = await new Promise<boolean>((resolve) => {
        sweeper.publish(topic, '', { qos: 1, retain: true }, (err) => resolve(!err));
      });
      if (ok) cleared += 1;
      else log('warn', 'could not clear retained topic', { topic });
    }
    return cleared;
  } finally {
    // Graceful close: give the in-flight QoS 1 publishes a chance to finish.
    await new Promise<void>((resolve) => {
      sweeper.end(false, {}, () => resolve());
      setTimeout(resolve, 5_000);
    });
  }
}

async function applyJob(job: Job): Promise<{ id: string; ok: boolean; error?: string }> {
  // Re-validate here as well: this is the value that ends up in a file path
  // and in a command argument.
  if (!TENANT_RE.test(job.tenantId)) {
    return { id: job.id, ok: false, error: 'invalid tenant id' };
  }
  try {
    if (job.action === 'create') {
      if (!job.password || job.password.length < 16 || job.password.length > 128) {
        return { id: job.id, ok: false, error: 'invalid password' };
      }
      // execFile, never a shell: no interpolation, no injection surface.
      await execFileAsync(CONFIG.mosquittoPasswd, ['-b', CONFIG.passwdFile, job.tenantId, job.password], {
        timeout: 10_000,
      });
    } else {
      try {
        await execFileAsync(CONFIG.mosquittoPasswd, ['-D', CONFIG.passwdFile, job.tenantId], {
          timeout: 10_000,
        });
      } catch (err) {
        // mosquitto_passwd exits non-zero when the user is absent. Deleting
        // something that is already gone is the desired end state, so treat it
        // as success -- otherwise the job retries forever and the queue jams.
        const message = err instanceof Error ? `${err.message} ${(err as { stderr?: string }).stderr ?? ''}` : String(err);
        if (!/not found in password file/i.test(message)) throw err;
        log('info', 'tenant already absent, nothing to delete', { tenant: job.tenantId });
      }
    }
    await reloadBroker();

    if (job.action === 'delete') {
      // The credential is gone either way, so a failure here only leaves stale
      // retained data behind -- never a half-deleted tenant.
      const cleared = await clearRetained(job.tenantId).catch((err) => {
        log('warn', 'could not clear retained messages', { tenant: job.tenantId, err: String(err) });
        return -1;
      });
      log('info', 'cleared retained messages for deleted tenant', { tenant: job.tenantId, cleared });
    }

    log('info', 'applied provisioning job', { action: job.action, tenant: job.tenantId });
    return { id: job.id, ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log('error', 'provisioning job failed', { action: job.action, tenant: job.tenantId, err: message });
    return { id: job.id, ok: false, error: message.slice(0, 300) };
  }
}

async function pollJobs(): Promise<void> {
  try {
    const res = await signedFetch('/api/bridge/jobs?limit=20', { method: 'GET' });
    if (!res.ok) {
      log('warn', 'job poll failed', { status: res.status });
      return;
    }
    const { jobs } = (await res.json()) as { jobs?: Job[] };
    if (!jobs?.length) return;

    const results = [];
    for (const job of jobs) {
      results.push(await applyJob(job));
    }

    const ack = await signedFetch('/api/bridge/jobs/ack', {
      method: 'POST',
      body: JSON.stringify({ results }),
    });
    if (!ack.ok) log('warn', 'job ack failed', { status: ack.status });
  } catch (err) {
    log('warn', 'job poll error', { err: String(err) });
  }
}

// ---------------------------------------------------------------------------
//  Lifecycle
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  await loadState();
  connectMqtt();

  setInterval(() => {
    void flush();
  }, CONFIG.flushIntervalMs);

  setInterval(() => {
    void pollJobs();
  }, CONFIG.jobPollIntervalMs);

  log('info', 'bridge started', {
    apiBase: CONFIG.apiBase,
    flushIntervalMs: CONFIG.flushIntervalMs,
  });
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', 'shutting down', { signal });
  try {
    await flush();
    await saveState();
    client?.end(true);
  } catch {
    /* best effort */
  }
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => log('error', 'unhandled rejection', { reason: String(reason) }));

main().catch((err) => {
  log('error', 'fatal', { err: String(err) });
  process.exit(1);
});
