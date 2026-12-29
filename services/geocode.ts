/**
 * Reverse geocoding, following the map provider.
 *
 * A Chinese-language session cannot reach `nominatim.openstreetmap.org`, so the
 * address lookup has to use the same provider as the map: Tencent's WebService
 * geocoder through the `/_TMapService` proxy (key injected server-side, never
 * in the browser) for `zh-CN`, Nominatim for everyone else.
 *
 * Results are cached by rounded coordinate. The status card re-runs this on
 * every telemetry frame while the car is moving, and the underlying endpoint is
 * metered per call -- without the cache a parked car with a jittering fix would
 * quietly burn the daily quota.
 */

import type { MapProvider } from './mapProvider';
import { wgs84ToGcj02 } from './coords';

const CACHE_LIMIT = 200;
const cache = new Map<string, string>();

function remember(key: string, value: string): void {
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

async function tencentAddress(lat: number, lng: number): Promise<string | null> {
  // The geocoder speaks GCJ-02 like the map does.
  const point = wgs84ToGcj02(lat, lng);
  const res = await fetch(
    `/_TMapService/service/geocoder/v1/?location=${point.lat},${point.lng}&get_poi=0`,
    { credentials: 'same-origin' },
  );
  if (!res.ok) return null;
  const body = (await res.json()) as { status?: number; result?: { address?: string } };
  if (body.status !== 0) return null;
  return body.result?.address ?? null;
}

async function nominatimAddress(lat: number, lng: number): Promise<string | null> {
  const res = await fetch(
    `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`,
    { headers: { 'User-Agent': 'OVMS-Mate/1.0' } },
  );
  if (!res.ok) return null;
  const json = (await res.json()) as {
    address?: {
      road?: string;
      house_number?: string;
      city?: string;
      town?: string;
      village?: string;
      suburb?: string;
      residential?: string;
      pedestrian?: string;
    };
  };
  const address = json.address;
  if (!address) return null;

  const street = address.road || address.pedestrian || address.residential || '';
  const number = address.house_number ? ` ${address.house_number}` : '';
  const area = address.city || address.town || address.village || address.suburb || '';

  if (street && area) return `${street}${number}, ${area}`;
  return street ? `${street}${number}` : area || null;
}

/**
 * Address for a WGS-84 coordinate, or null when the lookup fails or the
 * provider has nothing. Callers fall back to the raw coordinates.
 */
export async function reverseGeocode(
  lat: number,
  lng: number,
  provider: MapProvider,
): Promise<string | null> {
  const key = `${provider}:${lat.toFixed(4)},${lng.toFixed(4)}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached === '' ? null : cached;

  let address: string | null = null;
  try {
    address =
      provider === 'tencent' ? await tencentAddress(lat, lng) : await nominatimAddress(lat, lng);
  } catch {
    address = null;
  }

  remember(key, address ?? '');
  return address;
}

/** "12.34567, 89.01234" -- what a failed lookup falls back to. */
export function formatCoords(lat: number, lng: number): string {
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}
