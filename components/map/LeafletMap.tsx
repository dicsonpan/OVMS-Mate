/**
 * Leaflet + OpenStreetMap map.
 *
 * This is the original map, unchanged in behaviour, and it is what viewers
 * outside China get (see `services/mapProvider.ts`). It is loaded through a
 * dynamic import, so a session in China never downloads Leaflet.
 *
 * Two dependencies on overseas CDNs were removed while moving the component:
 * the stylesheet now comes from the bundle, and the marker icons are inline
 * SVG instead of images fetched from unpkg.
 */

import React, { useEffect } from 'react';
import { MapContainer, TileLayer, Marker, Popup, Polyline, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useI18n } from '../../services/i18n';
import type { DriveSession, TelemetryData } from '../../types';

/** Default pin, used while the car is parked and reports no heading. */
const pinIcon = L.divIcon({
  className: 'custom-pin-icon',
  html: `<svg width="25" height="41" viewBox="0 0 25 41" xmlns="http://www.w3.org/2000/svg">
           <path d="M12.5 0C5.6 0 0 5.6 0 12.5 0 22 12.5 41 12.5 41S25 22 25 12.5C25 5.6 19.4 0 12.5 0z" fill="#3b82f6" stroke="#ffffff" stroke-width="2"/>
           <circle cx="12.5" cy="12.5" r="4.5" fill="#ffffff"/>
         </svg>`,
  iconSize: [25, 41],
  iconAnchor: [12, 41],
  popupAnchor: [1, -34],
});

/** Heading arrow, rotated by the direction the module reports. */
const createRotatedIcon = (heading: number) =>
  L.divIcon({
    className: 'custom-car-icon',
    html: `<div style="transform: rotate(${heading}deg); width: 24px; height: 24px; display: flex; align-items: center; justify-content: center;">
             <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
               <path d="M12 2L2 22L12 18L22 22L12 2Z" fill="#3b82f6" stroke="white" stroke-width="2"/>
             </svg>
           </div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });

/** Component to auto-center map when car moves */
const RecenterMap = ({ lat, lng }: { lat: number; lng: number }) => {
  const map = useMap();
  useEffect(() => {
    map.setView([lat, lng], map.getZoom());
  }, [lat, lng, map]);
  return null;
};

export interface MapCanvasProps {
  telemetry: TelemetryData;
  activeDrive?: DriveSession | null;
  /** Whether the Tencent key is configured; the Leaflet map does not need it. */
  configured?: boolean;
}

const LeafletMap: React.FC<MapCanvasProps> = ({ telemetry, activeDrive }) => {
  const { t } = useI18n();
  const position: [number, number] = [telemetry.latitude, telemetry.longitude];

  const trajectory: [number, number][] = activeDrive
    ? activeDrive.path.map((p) => [p.lat, p.lng])
    : [];

  // Use direction for rotation if moving, otherwise 0
  const heading = telemetry.direction || 0;

  return (
    <MapContainer
      center={position}
      zoom={15}
      scrollWheelZoom={true}
      className="h-full w-full"
    >
      <TileLayer
        attribution={`&copy; <a href="https://www.openstreetmap.org/copyright">${t('map.attribution.osm')}</a>`}
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
      />

      {/* Car Marker - Uses directional arrow if direction available, else standard pin */}
      <Marker
        position={position}
        icon={telemetry.speed > 0 || telemetry.direction ? createRotatedIcon(heading) : pinIcon}
      >
        <Popup>
          <div className="text-slate-900">
            <strong>{telemetry.vehicleId || 'EV'}</strong>
            <br />
            {t('map.speed')}: {telemetry.speed.toFixed(0)} km/h
            <br />
            {t('map.soc')}: {telemetry.soc}%
            <br />
            {t('map.altitude')}: {telemetry.elevation}m
          </div>
        </Popup>
      </Marker>

      {/* Trajectory Polyline */}
      {trajectory.length > 0 && (
        <Polyline
          positions={trajectory}
          pathOptions={{ color: '#3b82f6', weight: 4, opacity: 0.7 }}
        />
      )}

      {/* Start marker for trajectory */}
      {trajectory.length > 0 && (
        <Marker position={trajectory[0]} opacity={0.6}>
          <Popup>{t('map.start')}</Popup>
        </Marker>
      )}

      <RecenterMap lat={position[0]} lng={position[1]} />
    </MapContainer>
  );
};

export default LeafletMap;
