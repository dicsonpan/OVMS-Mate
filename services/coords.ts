/**
 * Coordinate conversion for domestic map providers.
 *
 * The OVMS module reports raw GNSS coordinates, i.e. WGS-84. Chinese map
 * providers are required to serve GCJ-02 (and Baidu's BD-09 on top of it), so
 * a WGS-84 point drawn on a domestic base map lands 100-700 m away from where
 * the car actually is.
 *
 * The conversion is done locally rather than through a provider endpoint on
 * purpose: a drive trajectory is up to ~2000 points, the online converters cap
 * a request at 40-100 points and bill each one, and the algorithm is
 * deterministic. The database keeps WGS-84; only the rendering layer converts,
 * which is also what makes switching between two GCJ-02 providers free.
 *
 * The algorithm is the widely published GCJ-02 offset function. It is only
 * meaningful inside mainland China: Tencent returns WGS-84 for overseas
 * positions, so `outOfChina()` short-circuits the conversion there.
 */

const PI = Math.PI;
/** Krasovsky 1940 semi-major axis, as used by the GCJ-02 offset function. */
const AXIS = 6378245.0;
/** Krasovsky 1940 eccentricity squared. */
const EE = 0.00669342162296594323;

export interface LatLng {
  lat: number;
  lng: number;
}

/**
 * Conventional bounding box used to decide whether the offset applies.
 *
 * It covers the mainland, Hong Kong and Macao, and also Taiwan -- which is why
 * `needsGcj02()` adds the Taiwan exclusion on top.
 */
export function outOfChina(lat: number, lng: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

/**
 * Whether the GCJ-02 offset applies at this point.
 *
 * Tencent documents GCJ-02 for mainland China, Hong Kong and Macao, and WGS-84
 * for Taiwan and everything overseas -- so Taiwan must not be converted even
 * though it sits inside the conventional bounding box. The car this project
 * serves is in Shanghai, so this is defensive: a drive or a charging location
 * in Taiwan would otherwise be drawn a few hundred metres off.
 */
export function needsGcj02(lat: number, lng: number): boolean {
  if (outOfChina(lat, lng)) return false;
  // Taiwan island, plus the Penghu and Lanyu groups.
  if (lat >= 21.8 && lat <= 25.4 && lng >= 119.5 && lng <= 122.1) return false;
  return true;
}

function transformLat(x: number, y: number): number {
  let ret =
    -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320.0 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret =
    300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

/** WGS-84 (GNSS) to GCJ-02 (Tencent, AMap). A no-op where the offset does not apply. */
export function wgs84ToGcj02(lat: number, lng: number): LatLng {
  if (!needsGcj02(lat, lng)) return { lat, lng };

  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);

  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);

  dLat = (dLat * 180.0) / (((AXIS * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((AXIS / sqrtMagic) * Math.cos(radLat) * PI);

  return { lat: lat + dLat, lng: lng + dLng };
}
