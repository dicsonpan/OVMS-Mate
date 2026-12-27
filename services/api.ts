/**
 * HTTP client for the OVMS Mate API.
 *
 * Two things every request needs beyond the URL:
 *
 *  * `credentials: 'same-origin'` -- the session is an HttpOnly cookie, so the
 *    browser has to be told to send it. The API and the SPA are served by the
 *    same Worker, which is why no base URL is needed and why there is no CORS
 *    configuration anywhere.
 *
 *  * `X-Requested-With: ovmsmate` on anything that changes state. The server
 *    rejects state-changing requests without it; a cross-origin page cannot
 *    set a custom header without a preflight we never answer.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (init.method && init.method !== 'GET' && init.method !== 'HEAD') {
    headers.set('X-Requested-With', 'ovmsmate');
  }

  const res = await fetch(path, { ...init, headers, credentials: 'same-origin' });

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const body = (data ?? {}) as { error?: string; code?: string };
    throw new ApiError(body.error || `请求失败（${res.status}）`, res.status, body.code);
  }
  return data as T;
}

const get = <T>(path: string) => request<T>(path);
const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
const put = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'PUT', body: JSON.stringify(body) });
const patch = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
const del = <T>(path: string) => request<T>(path, { method: 'DELETE' });

// ---------------------------------------------------------------------------
//  Shapes
// ---------------------------------------------------------------------------

export type BetaStatus = 'none' | 'pending' | 'approved' | 'rejected';

export interface SessionUser {
  id: string;
  email: string;
  emailVerifiedAt: string | null;
}

export interface SessionResponse {
  authenticated: boolean;
  user: SessionUser | null;
  role: 'admin' | 'user' | null;
  beta: BetaStatus;
}

export interface Vehicle {
  id: string;
  name: string;
  vin: string | null;
  ovms_vehicle_id: string | null;
  ovms_type: string | null;
  timezone: string;
  odometer_km: number | null;
  pack_capacity_kwh: number | null;
  created_at: string;
  tenant_id?: string | null;
  topic_prefix?: string | null;
  provisioned_at?: string | null;
  last_seen_at?: string | null;
  revoked_at?: string | null;
  last_ts?: string | null;
  soc?: number | null;
  range_est_km?: number | null;
  charging?: number | null;
  car_awake?: number | null;
  poller_mode?: number | null;
  data_age_s?: number | null;
  lat?: number | null;
  lng?: number | null;
  v3_connected?: number | null;
}

export interface MqttCredentials {
  server: string;
  port: number;
  tls: boolean;
  username: string;
  password: string;
  topicPrefix: string;
  provisioned?: boolean;
  note?: string;
}

export interface OvmsInstructions {
  command: string;
  notes: string[];
}

export interface LatestResponse {
  latest: Record<string, unknown> | null;
  metrics: Record<string, string>;
  freshness: Freshness;
}

export interface Freshness {
  live: boolean;
  /**
   * Null when the car is not answering: `xi3.s.age` is a retained metric that
   * stops advancing once the car sleeps, so it cannot be trusted there.
   */
  ageSeconds: number | null;
  reason: string;
  /** True only when the module reports a GNSS fix. */
  gpsFix?: boolean;
  /** Satellites in view, when the module reports it. */
  satCount?: number | null;
}

export interface BetaApplication {
  id: string;
  user_id?: string;
  status: Exclude<BetaStatus, 'none'>;
  vehicle_model: string | null;
  ovms_module: string | null;
  contact: string | null;
  note: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  created_at: string;
  updated_at: string;
  user_email?: string;
  email_verified_at?: string | null;
}

export interface AdminUser {
  id: string;
  email: string;
  email_verified_at: string | null;
  status: string;
  created_at: string;
  vehicles: number;
  beta_status: BetaStatus | null;
}

export interface TariffSegment {
  id: string;
  location_id: string;
  start_min: number;
  end_min: number;
  rate: number;
}

export interface ChargingLocation {
  id: string;
  name: string;
  lat: number | null;
  lng: number | null;
  radius_m: number;
  is_flat_rate: number;
  flat_rate: number | null;
  currency: string;
  created_at: string;
  segments: TariffSegment[];
}

export interface AiConfig {
  provider: 'gemini' | 'openai';
  baseUrl: string | null;
  model: string | null;
  hasApiKey: boolean;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
//  Endpoints
// ---------------------------------------------------------------------------

export const api = {
  health: () => get<{ emailAvailable: boolean; betaOpen: boolean }>('/api/health'),

  session: () => get<SessionResponse>('/api/session'),

  auth: {
    register: (email: string, password: string) =>
      post<{ ok: boolean; emailAvailable: boolean; message: string }>('/api/auth/register', {
        email,
        password,
      }),
    login: (email: string, password: string) =>
      post<{ ok: boolean; user: SessionUser }>('/api/auth/login', { email, password }),
    logout: () => post<{ ok: boolean }>('/api/auth/logout'),
    resendVerification: (email: string) =>
      post<{ ok: boolean; emailAvailable: boolean; message: string }>(
        '/api/auth/resend-verification',
        { email },
      ),
    requestReset: (email: string) =>
      post<{ ok: boolean; message: string }>('/api/auth/password-reset/request', { email }),
    resetPassword: (token: string, password: string) =>
      post<{ ok: boolean; message: string }>('/api/auth/password-reset', { token, password }),
  },

  beta: {
    status: () => get<{ status: BetaStatus; application: BetaApplication | null }>('/api/beta/status'),
    apply: (input: {
      vehicleModel: string;
      ovmsModule: string;
      contact: string;
      note?: string;
    }) => post<{ ok: boolean; status: BetaStatus }>('/api/beta/apply', input),
  },

  admin: {
    listApplications: (status?: string) =>
      get<{ applications: BetaApplication[] }>(
        `/api/admin/beta/applications${status ? `?status=${encodeURIComponent(status)}` : ''}`,
      ),
    decide: (id: string, decision: 'approved' | 'rejected', note?: string) =>
      post<{ ok: boolean; status: string; verifyLink: string | null; applicantEmail: string }>(
        `/api/admin/beta/applications/${id}/decision`,
        { decision, note },
      ),
    users: () => get<{ users: AdminUser[] }>('/api/admin/users'),
    verifyLink: (userId: string) =>
      post<{ ok: boolean; email: string; verifyLink: string }>(
        `/api/admin/users/${userId}/verify-link`,
      ),
  },

  vehicles: {
    list: () => get<{ vehicles: Vehicle[] }>('/api/vehicles'),
    create: (input: { name: string; ovmsVehicleId?: string; timezone?: string }) =>
      post<{ vehicle: Vehicle; mqtt: MqttCredentials; ovmsConfig: OvmsInstructions }>(
        '/api/vehicles',
        input,
      ),
    update: (id: string, input: Record<string, unknown>) =>
      patch<{ ok: boolean }>(`/api/vehicles/${id}`, input),
    remove: (id: string) => del<{ ok: boolean }>(`/api/vehicles/${id}`),
    rotateCredentials: (id: string) =>
      post<{ ok: boolean; mqtt: MqttCredentials; ovmsConfig: OvmsInstructions }>(
        `/api/vehicles/${id}/credentials/rotate`,
      ),
    revealCredentials: (id: string, password: string) =>
      post<{ mqtt: MqttCredentials; ovmsConfig: OvmsInstructions }>(
        `/api/vehicles/${id}/credentials/reveal`,
        { password },
      ),
  },

  telemetry: {
    latest: (vehicleId: string) => get<LatestResponse>(`/api/vehicles/${vehicleId}/latest`),
    history: (vehicleId: string, params: { from: number; to: number; resolution?: '1m' | 'raw' }) =>
      get<{ resolution: string; points: Array<Record<string, number | null>> }>(
        `/api/vehicles/${vehicleId}/history?from=${params.from}&to=${params.to}&resolution=${
          params.resolution ?? '1m'
        }`,
      ),
  },

  drives: {
    list: (vehicleId: string, params: { limit?: number; offset?: number; from?: string; to?: string }) => {
      const q = new URLSearchParams();
      if (params.limit) q.set('limit', String(params.limit));
      if (params.offset) q.set('offset', String(params.offset));
      if (params.from) q.set('from', params.from);
      if (params.to) q.set('to', params.to);
      return get<{ drives: Array<Record<string, unknown>> }>(
        `/api/vehicles/${vehicleId}/drives?${q.toString()}`,
      );
    },
    points: (vehicleId: string, driveId: string, max = 200) =>
      get<{ points: Array<Record<string, number | null>>; total: number; stride: number }>(
        `/api/vehicles/${vehicleId}/drives/${driveId}/points?max=${max}`,
      ),
  },

  charges: {
    list: (
      vehicleId: string,
      params: { limit?: number; offset?: number; from?: string; to?: string },
    ) => {
      const q = new URLSearchParams();
      if (params.limit) q.set('limit', String(params.limit));
      if (params.offset) q.set('offset', String(params.offset));
      if (params.from) q.set('from', params.from);
      if (params.to) q.set('to', params.to);
      return get<{ charges: Array<Record<string, unknown>> }>(
        `/api/vehicles/${vehicleId}/charges?${q.toString()}`,
      );
    },
    points: (vehicleId: string, chargeId: string) =>
      get<{ points: Array<Record<string, number | null>> }>(
        `/api/vehicles/${vehicleId}/charges/${chargeId}/points`,
      ),
  },

  locations: {
    list: () => get<{ locations: ChargingLocation[] }>('/api/locations'),
    create: (input: {
      name: string;
      lat?: number | null;
      lng?: number | null;
      radiusM?: number;
      isFlatRate: boolean;
      flatRate?: number | null;
      currency?: string;
      segments?: Array<{ startMin: number; endMin: number; rate: number }>;
    }) => post<{ ok: boolean; id: string }>('/api/locations', input),
    remove: (id: string) => del<{ ok: boolean }>(`/api/locations/${id}`),
  },

  ai: {
    config: () => get<{ config: AiConfig | null }>('/api/ai/config'),
    saveConfig: (input: {
      provider: 'gemini' | 'openai';
      baseUrl?: string | null;
      model?: string | null;
      apiKey?: string;
    }) => put<{ ok: boolean }>('/api/ai/config', input),
    clearConfig: () => del<{ ok: boolean }>('/api/ai/config'),
    analyze: (drive: {
      distance: number;
      duration: number;
      consumption: number;
      efficiency: number;
      startSoc: number;
      endSoc: number | null;
    }) => post<{ text: string }>('/api/ai/analyze', { drive }),
  },
};

/**
 * Opens the live telemetry stream and keeps it open.
 *
 * The Worker authenticates the upgrade with the session cookie and then hands
 * the socket to the vehicle's Durable Object, so there is no token to pass.
 * `onStatus` exists so the UI can tell "no data yet" apart from "the socket
 * died" -- on the long path from the broker host to Cloudflare that happens,
 * so the socket reconnects with backoff instead of leaving a frozen dashboard.
 */
export function openStream(
  vehicleId: string,
  onMessage: (data: unknown) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${window.location.host}/api/vehicles/${vehicleId}/stream`;

  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let attempt = 0;

  const connect = (): void => {
    if (disposed) return;
    ws = new WebSocket(url);

    ws.onopen = () => {
      attempt = 0;
      onStatus?.(true);
    };
    ws.onmessage = (event) => {
      try {
        onMessage(JSON.parse(event.data));
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onerror = () => {
      /* onclose always follows, and that is where we retry */
    };
    ws.onclose = () => {
      onStatus?.(false);
      if (disposed) return;
      const delay = Math.min(30_000, 1000 * 2 ** attempt);
      attempt += 1;
      timer = setTimeout(connect, delay);
    };
  };

  connect();

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close();
    }
  };
}
