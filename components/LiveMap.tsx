/**
 * Map dispatcher.
 *
 * The engine follows the viewer's location: inside China (mainland, Hong Kong,
 * Macao, Taiwan) the map renders with Tencent Location Service, everywhere
 * else it stays the Leaflet / OpenStreetMap map this app has always used. The
 * rule itself lives in `services/mapProvider.ts`; this component only picks the
 * implementation and owns the parts both share (lazy chunk, speed overlay).
 *
 * Both implementations are loaded through `lazy()`, so a session only
 * downloads the map engine it actually renders.
 */

import React, { Suspense, lazy } from 'react';
import { useI18n } from '../services/i18n';
import { useMapProvider } from '../services/mapProvider';
import type { TelemetryData, DriveSession } from '../types';
import type { MapCanvasProps } from './map/LeafletMap';

const LeafletMap = lazy(() => import('./map/LeafletMap'));
const TencentMap = lazy(() => import('./map/TencentMap'));

interface LiveMapProps {
  telemetry: TelemetryData;
  activeDrive?: DriveSession | null;
}

const LiveMap: React.FC<LiveMapProps> = ({ telemetry, activeDrive }) => {
  const { t } = useI18n();
  const { provider, configured } = useMapProvider();

  // Until the location probe answers, show the placeholder rather than
  // mounting an engine that may be thrown away a moment later.
  const Impl: React.LazyExoticComponent<React.ComponentType<MapCanvasProps>> | null =
    provider === null ? null : provider === 'tencent' ? TencentMap : LeafletMap;

  return (
    <div className="h-full w-full relative z-0">
      {Impl ? (
        <Suspense
          fallback={
            <div className="h-full w-full flex items-center justify-center text-xs text-slate-500">
              {t('common.loading')}
            </div>
          }
        >
          <Impl telemetry={telemetry} activeDrive={activeDrive} configured={configured} />
        </Suspense>
      ) : (
        <div className="h-full w-full flex items-center justify-center text-xs text-slate-500">
          {t('map.loading')}
        </div>
      )}

      {/* Map Overlay Stats */}
      <div className="absolute top-4 right-4 z-[400] bg-slate-800/90 backdrop-blur p-3 rounded-lg border border-slate-600 shadow-xl pointer-events-none">
        <div className="text-xs text-slate-400">{t('map.currentSpeed')}</div>
        <div className="text-xl font-mono font-bold text-white">
          {telemetry.speed.toFixed(0)} <span className="text-xs">km/h</span>
        </div>
      </div>
    </div>
  );
};

export default LiveMap;
