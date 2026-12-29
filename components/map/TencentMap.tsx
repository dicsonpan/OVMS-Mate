/**
 * Tencent Location Service map (JavaScript API GL).
 *
 * Used for viewers inside China -- see `services/mapProvider.ts`. Two things
 * are deliberate:
 *
 * 1. **No key in the browser.** `_TMapSecurityConfig.serviceHost` points at
 *    this app's own Worker, which injects the key server-side and forwards the
 *    four upstream endpoints the SDK needs. The SDK URL therefore carries no
 *    `key=` parameter, and a stolen bundle leaks nothing.
 * 2. **Coordinates are converted locally.** The module reports WGS-84; Tencent
 *    serves GCJ-02 on the mainland and in Hong Kong and Macao, so every point
 *    goes through `wgs84ToGcj02()` before it is drawn. Nothing is written back
 *    in GCJ-02.
 *
 * If the SDK cannot be loaded (blocked, offline) this component shows a message
 * instead of silently falling back to OpenStreetMap: the fallback would be a
 * non-compliant base map for a viewer in China, and a wrong map is worse than
 * no map.
 */

import React, { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../services/i18n';
import { wgs84ToGcj02 } from '../../services/coords';
import type { MapCanvasProps } from './LeafletMap';

declare global {
  interface Window {
    TMap?: any;
    _TMapSecurityConfig?: { serviceHost: string };
  }
}

const SDK_URL = 'https://map.qq.com/api/gljs?v=1.exp';
const PROXY_PATH = '/_TMapService';

const CAR_SVG =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
      '<path d="M12 2L2 22L12 18L22 22L12 2Z" fill="#3b82f6" stroke="white" stroke-width="2"/>' +
      '</svg>',
  );

const START_SVG =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">' +
      '<circle cx="8" cy="8" r="6" fill="#94a3b8" stroke="white" stroke-width="2"/>' +
      '</svg>',
  );

let sdkPromise: Promise<any> | null = null;

function loadSdk(): Promise<any> {
  if (window.TMap) return Promise.resolve(window.TMap);
  if (sdkPromise) return sdkPromise;

  sdkPromise = new Promise((resolve, reject) => {
    // Must be set before the script tag: the SDK reads it while loading and
    // routes its key-carrying requests through this host instead.
    window._TMapSecurityConfig = { serviceHost: `${window.location.origin}${PROXY_PATH}` };

    const script = document.createElement('script');
    script.src = SDK_URL;
    script.async = true;
    script.onload = () => {
      if (window.TMap) resolve(window.TMap);
      else reject(new Error('TMap missing after script load'));
    };
    script.onerror = () => {
      // Allow a later mount to retry instead of caching the failure forever.
      sdkPromise = null;
      reject(new Error('TMap script failed to load'));
    };
    document.head.appendChild(script);
  });

  return sdkPromise;
}

type Status = 'loading' | 'ready' | 'unconfigured' | 'error';

const TencentMap: React.FC<MapCanvasProps> = ({ telemetry, activeDrive, configured }) => {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<Status>('loading');

  const mapRef = useRef<any>(null);
  const markerRef = useRef<any>(null);
  const polylineRef = useRef<any>(null);
  const infoRef = useRef<any>(null);
  /** Latest telemetry, read by the click handler without re-binding the layer. */
  const telemetryRef = useRef(telemetry);
  telemetryRef.current = telemetry;
  const tRef = useRef(t);
  tRef.current = t;

  // --- one-time setup: proxy check, SDK, map, layers -----------------------
  useEffect(() => {
    let cancelled = false;

    const setup = async () => {
      // The location probe in `services/mapProvider.ts` already asked the
      // Worker whether a key is configured; a missing secret must show an
      // explanation rather than a blank map.
      if (!configured) {
        setStatus('unconfigured');
        return;
      }

      const TMap = await loadSdk();
      if (cancelled || !containerRef.current) return;

      const start = wgs84ToGcj02(telemetryRef.current.latitude, telemetryRef.current.longitude);
      const map = new TMap.Map(containerRef.current, {
        center: new TMap.LatLng(start.lat, start.lng),
        zoom: 15,
      });

      const markers = new TMap.MultiMarker({
        id: 'ovms-markers',
        map,
        styles: {
          car: new TMap.MarkerStyle({ width: 24, height: 24, anchor: { x: 12, y: 12 }, src: CAR_SVG }),
          start: new TMap.MarkerStyle({ width: 16, height: 16, anchor: { x: 8, y: 8 }, src: START_SVG }),
        },
        geometries: [],
      });

      const polyline = new TMap.MultiPolyline({
        id: 'ovms-route',
        map,
        styles: { route: new TMap.PolylineStyle({ color: '#3b82f6', width: 4 }) },
        geometries: [],
      });

      try {
        const info = new TMap.InfoWindow({
          map,
          position: new TMap.LatLng(start.lat, start.lng),
          content: '',
        });
        info.close();
        markers.on('click', (evt: any) => {
          const current = telemetryRef.current;
          info.setContent(
            `<div style="color:#0f172a;min-width:120px">
               <strong>${current.vehicleId || 'EV'}</strong><br/>
               ${tRef.current('map.speed')}: ${current.speed.toFixed(0)} km/h<br/>
               ${tRef.current('map.soc')}: ${current.soc}%<br/>
               ${tRef.current('map.altitude')}: ${current.elevation}m
             </div>`,
          );
          info.setPosition(evt?.geometry?.position ?? map.getCenter());
          info.open();
        });
        infoRef.current = info;
      } catch {
        // An info window is a nicety; the map itself must still work.
      }

      mapRef.current = map;
      markerRef.current = markers;
      polylineRef.current = polyline;
      setStatus('ready');
    };

    setup().catch(() => {
      if (!cancelled) setStatus('error');
    });

    return () => {
      cancelled = true;
      try {
        mapRef.current?.destroy?.();
      } catch {
        /* already gone */
      }
      mapRef.current = null;
      markerRef.current = null;
      polylineRef.current = null;
      infoRef.current = null;
    };
  }, [configured]);

  // --- per-update: position, heading, trajectory --------------------------
  useEffect(() => {
    const TMap = window.TMap;
    const map = mapRef.current;
    if (status !== 'ready' || !TMap || !map) return;

    const car = wgs84ToGcj02(telemetry.latitude, telemetry.longitude);
    const carLatLng = new TMap.LatLng(car.lat, car.lng);

    // `rotate` is counter-clockwise on Tencent; a GNSS heading is clockwise.
    const heading = telemetry.direction || 0;
    markerRef.current?.setStyles({
      car: new TMap.MarkerStyle({
        width: 24,
        height: 24,
        anchor: { x: 12, y: 12 },
        src: CAR_SVG,
        rotate: (360 - heading) % 360,
      }),
    });

    const geometries: any[] = [{ id: 'car', styleId: 'car', position: carLatLng }];

    const path = (activeDrive?.path ?? []).map((p) => {
      const point = wgs84ToGcj02(p.lat, p.lng);
      return new TMap.LatLng(point.lat, point.lng);
    });

    if (path.length > 0) {
      geometries.push({ id: 'start', styleId: 'start', position: path[0] });
      polylineRef.current?.setGeometries([{ id: 'route', styleId: 'route', paths: [path] }]);
    } else {
      polylineRef.current?.setGeometries([]);
    }

    markerRef.current?.setGeometries(geometries);
    map.setCenter(carLatLng);
  }, [
    status,
    telemetry.latitude,
    telemetry.longitude,
    telemetry.direction,
    activeDrive,
  ]);

  return (
    <div className="relative h-full w-full">
      {/* The SDK needs a container with a resolved height. */}
      <div ref={containerRef} className="h-full w-full" />
      {status === 'loading' && (
        <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-400">
          {t('map.loading')}
        </div>
      )}
      {status === 'unconfigured' && (
        <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-xs text-slate-400">
          {t('map.notConfigured')}
        </div>
      )}
      {status === 'error' && (
        <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-xs text-slate-400">
          {t('map.loadFailed')}
        </div>
      )}
    </div>
  );
};

export default TencentMap;
