/**
 * Which map engine to render -- decided by where the viewer is, not by the UI
 * language.
 *
 * The reason the original Leaflet map fails is network reachability, not
 * wording: OpenStreetMap tiles are unreachable from inside China. So the rule
 * is geographic:
 *
 *   viewer in China (mainland, Hong Kong, Macao, Taiwan) -> Tencent Location Service
 *   anywhere else                                       -> Leaflet + OpenStreetMap
 *
 * The viewer's country comes from Cloudflare's edge (`request.cf.country`) via
 * the `/_TMapService/status` probe, so no permission prompt, no third-party IP
 * lookup and no client-side guesswork. Hong Kong, Macao and Taiwan arrive as
 * their own country codes and are folded into "China" here.
 *
 * Two escape hatches exist because edge geolocation is not perfect -- a
 * mainland viewer behind a foreign VPN would otherwise be served a map that
 * cannot load:
 *   * `?map=tencent|leaflet` in the URL, applied to that page load only;
 *   * a persisted override in Settings.
 *
 * When the probe fails (offline, Worker unreachable) the language is the only
 * signal left, and a Chinese UI is the better guess for a viewer in China.
 */

import { useCallback, useEffect, useState } from 'react';
import { detectLocale, type Locale } from './i18n';

export type MapProvider = 'tencent' | 'leaflet';
export type MapOverride = 'auto' | MapProvider;

/** China, including Hong Kong, Macao and Taiwan. */
const CHINA = new Set(['CN', 'HK', 'MO', 'TW']);

const OVERRIDE_KEY = 'ovmsmate:map';

interface Probe {
  configured: boolean;
  country: string | null;
}

let probePromise: Promise<Probe> | null = null;

function probe(): Promise<Probe> {
  if (!probePromise) {
    probePromise = fetch('/_TMapService/status', { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) return { configured: false, country: null };
        const body = (await res.json()) as { configured?: boolean; country?: string | null };
        return { configured: body.configured === true, country: body.country ?? null };
      })
      .catch(() => ({ configured: false, country: null }));
  }
  return probePromise;
}

/** Language-based fallback, used only when the country is unknown. */
export function mapProviderFor(locale: Locale): MapProvider {
  return locale === 'zh-CN' ? 'tencent' : 'leaflet';
}

function readQueryOverride(): MapProvider | null {
  try {
    const value = new URLSearchParams(window.location.search).get('map');
    if (value === 'tencent' || value === 'leaflet') return value;
    return null;
  } catch {
    return null;
  }
}

function readStoredOverride(): MapOverride {
  try {
    const value = localStorage.getItem(OVERRIDE_KEY);
    return value === 'tencent' || value === 'leaflet' ? value : 'auto';
  } catch {
    return 'auto';
  }
}

function writeStoredOverride(next: MapOverride): void {
  try {
    if (next === 'auto') localStorage.removeItem(OVERRIDE_KEY);
    else localStorage.setItem(OVERRIDE_KEY, next);
  } catch {
    // An unpersistable choice still applies to this session.
  }
}

interface Resolved {
  provider: MapProvider;
  configured: boolean;
  country: string | null;
}

export async function resolveMapProvider(): Promise<Resolved> {
  const { configured, country } = await probe();

  const query = readQueryOverride();
  if (query) return { provider: query, configured, country };

  const stored = readStoredOverride();
  if (stored !== 'auto') return { provider: stored, configured, country };

  if (country) {
    return { provider: CHINA.has(country.toUpperCase()) ? 'tencent' : 'leaflet', configured, country };
  }

  return { provider: mapProviderFor(detectLocale()), configured, country };
}

// --- React wiring ----------------------------------------------------------
// The override is set in Settings but read by the map, which may be mounted in
// a different part of the tree, so a tiny external store keeps them in sync.

const listeners = new Set<() => void>();

export interface MapState {
  /** Null until the probe resolves; render a placeholder rather than guessing. */
  provider: MapProvider | null;
  /** Whether the Tencent key is configured on the server. */
  configured: boolean;
  override: MapOverride;
  setOverride: (next: MapOverride) => void;
}

export function useMapProvider(): MapState {
  const [provider, setProvider] = useState<MapProvider | null>(null);
  const [configured, setConfigured] = useState(false);
  const [override, setOverrideState] = useState<MapOverride>(() => readStoredOverride());

  useEffect(() => {
    let cancelled = false;

    const update = () => {
      void resolveMapProvider().then((resolved) => {
        if (cancelled) return;
        setProvider(resolved.provider);
        setConfigured(resolved.configured);
      });
    };

    update();
    listeners.add(update);
    return () => {
      cancelled = true;
      listeners.delete(update);
    };
  }, []);

  const setOverride = useCallback((next: MapOverride) => {
    writeStoredOverride(next);
    setOverrideState(next);
    listeners.forEach((fn) => fn());
  }, []);

  return { provider, configured, override, setOverride };
}
