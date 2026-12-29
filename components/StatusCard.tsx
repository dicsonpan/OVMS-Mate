import React, { useEffect, useState } from 'react';
import { formatNumber, useI18n, type MessageKey } from '../services/i18n';
import { useMapProvider } from '../services/mapProvider';
import { formatCoords, reverseGeocode } from '../services/geocode';
import type { TelemetryData } from '../types';

// TeslaMate-style duration format: HH:MM
const formatDuration = (seconds: number | null | undefined) => {
  if (!seconds && seconds !== 0) return '--:--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}:${m.toString().padStart(2, '0')}`;
};

interface StatusCardProps {
  data: TelemetryData;
  vehicleName?: string;
}

const StatusCard: React.FC<StatusCardProps> = ({ data, vehicleName }) => {
  const { t, locale } = useI18n();
  const { provider: mapProvider } = useMapProvider();
  const [displayLocation, setDisplayLocation] = useState<string>(t('status.locating'));

  /**
   * A metric the car never published reads as a dash, not as zero. OVMS only
   * sends what changed, so an absent metric means "we do not know" and printing
   * `0.0A` for it would look like a measurement.
   */
  const fmt = (v: number | undefined, digits: number, unit = ''): string =>
    v === undefined || v === null || Number.isNaN(v) ? '—' : `${v.toFixed(digits)}${unit}`;

  // Effect to handle Location logic (OVMS Name vs Reverse Geocoding)
  useEffect(() => {
    if (!data) return;
    let cancelled = false;

    // 1. Priority: Use OVMS Location Name if defined (e.g. "Home", "Office")
    if (data.locationName && data.locationName.trim() !== '') {
      setDisplayLocation(data.locationName);
      return;
    }

    // 2. Fallback: coordinates -> address, through the same provider as the map
    if (data.latitude && data.longitude) {
      setDisplayLocation(formatCoords(data.latitude, data.longitude));
      // The provider is unknown until the location probe answers; showing the
      // coordinates for a moment beats geocoding through the wrong service.
      if (mapProvider) {
        void reverseGeocode(data.latitude, data.longitude, mapProvider).then((address) => {
          if (!cancelled && address) setDisplayLocation(address);
        });
      }
    } else {
      // The server withholds coordinates when the module has no GNSS fix, so
      // this is a real "we do not know where the car is", not a lookup that
      // failed. Say which one it is.
      setDisplayLocation(data.gpsFix === false ? t('status.noGps') : t('status.locationUnknown'));
    }

    return () => {
      cancelled = true;
    };
  }, [
    data?.locationName,
    data?.latitude,
    data?.longitude,
    data?.gpsFix,
    mapProvider,
    t,
  ]);

  if (!data) return null;

  // The server derives the whole verdict (activity, lock, doors, charging)
  // from the raw i3 metrics in worker/status.ts. Recomputing any of it in the
  // browser is what produced the old false "CHARGING" badge: `v.c.charging`
  // is a retained metric on this firmware and stayed "yes" for six hours after
  // the cable was unplugged.
  const status = data.status;
  const stale = data.freshness ? !data.freshness.live : false;
  const bodyStale = status?.bodyStale ?? stale;

  const activityKey: Record<string, MessageKey> = {
    driving: 'status.driving',
    charging: 'status.charging',
    connected: 'status.connected',
    parked: 'status.parked',
    asleep: 'status.asleep',
    offline: 'status.offline',
  };
  const state = status
    ? t(activityKey[status.activity] ?? 'status.parked')
    : stale
      ? t('status.asleep')
      : (data.driveTime > 1 || data.speed > 0)
        ? t('status.driving')
        : t('status.parked');
  const stateDuration = status
    ? status.stateDurationS
    : stale
      ? (data.freshness?.ageSeconds ?? null)
      : data.driveTime > 1 || data.speed > 0
        ? data.driveTime
        : data.parkTime;

  const dotColor: Record<string, string> = {
    driving: 'bg-blue-500 animate-pulse',
    charging: 'bg-green-400 animate-pulse',
    connected: 'bg-teal-400',
    parked: 'bg-green-500',
    asleep: 'bg-purple-600',
    offline: 'bg-slate-500',
  };

  // Doors are tri-state: an unpublished metric is "unknown", not "closed".
  // Only open (or explicitly unknown) ones take space in the badge row.
  const charge = status?.charging;
  const doorEntries: Array<{
    key: keyof NonNullable<typeof status>['doors'];
    label: string;
    icon: string;
  }> = [
    { key: 'fl', label: t('status.door.fl'), icon: '🚪' },
    { key: 'fr', label: t('status.door.fr'), icon: '🚪' },
    { key: 'rl', label: t('status.door.rl'), icon: '🚪' },
    { key: 'rr', label: t('status.door.rr'), icon: '🚪' },
    { key: 'hood', label: t('status.door.hood'), icon: '🚘' },
    { key: 'trunk', label: t('status.door.trunk'), icon: '📦' },
    { key: 'chargePort', label: t('status.door.chargePort'), icon: '🔌' },
  ];
  const openDoorBadges = status
    ? doorEntries.filter((d) => status.doors[d.key] === true)
    : [
        { key: 'fl' as const, label: t('status.door.fl'), icon: '🚪', val: data.doorFL },
        { key: 'fr' as const, label: t('status.door.fr'), icon: '🚪', val: data.doorFR },
        { key: 'rl' as const, label: t('status.door.rl'), icon: '🚪', val: data.doorRL },
        { key: 'rr' as const, label: t('status.door.rr'), icon: '🚪', val: data.doorRR },
        { key: 'hood' as const, label: t('status.door.hood'), icon: '🚘', val: data.doorHood },
        { key: 'trunk' as const, label: t('status.door.trunk'), icon: '📦', val: data.doorTrunk },
        {
          key: 'chargePort' as const,
          label: t('status.door.chargePort'),
          icon: '🔌',
          val: data.doorChargePort,
        },
      ].filter((d) => d.val === true);
  const locked = status?.locked ?? (data.locked === undefined ? null : data.locked);

  return (
    <div className="space-y-4">
      {/* MAIN CARD: Vehicle Name, Status, SOC, Odometer, Range */}
      <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 shadow-xl">
        <div className="flex justify-between items-center mb-4">
          <h2 className="text-2xl font-bold text-white tracking-tight">
            {vehicleName || data.vehicleId || t('status.myCar')}
          </h2>
          <div className="flex flex-wrap gap-1 justify-end max-w-[55%]">
            {locked !== null && (
              <div
                title={bodyStale ? t('status.bodyStaleTitle') : undefined}
                className={`px-2 py-1 rounded-md text-[0.625rem] flex items-center gap-1 border border-slate-600 ${
                  bodyStale ? 'bg-slate-700/50 text-slate-400' : locked ? 'bg-slate-700' : 'bg-red-500 animate-pulse'
                }`}
              >
                <span>{locked ? '🔒' : '🔓'}</span>
                <span className="font-bold text-slate-300 uppercase">
                  {locked ? t('status.locked') : t('status.unlocked')}
                </span>
                {bodyStale && <span className="text-slate-500 normal-case">· {t('status.lastKnown')}</span>}
              </div>
            )}
            {openDoorBadges.map((s) => (
              <div
                key={s.key}
                title={bodyStale ? t('status.bodyStaleTitle') : undefined}
                className={`px-2 py-1 rounded-md text-[0.625rem] flex items-center gap-1 border border-slate-600 ${
                  bodyStale ? 'bg-slate-700/50 text-slate-400' : 'bg-red-500/80'
                }`}
              >
                <span>{s.icon}</span>
                <span className="font-bold text-slate-200 uppercase">{s.label}</span>
                {bodyStale && <span className="text-slate-500 normal-case">· {t('status.lastKnown')}</span>}
              </div>
            ))}
          </div>
        </div>

        {/* DRIVE STATE & DURATION */}
        <div className="flex items-center gap-3 bg-slate-900/40 p-3 rounded-xl border border-slate-700/50">
          <div className={`w-3 h-3 rounded-full ${dotColor[status?.activity ?? ''] ?? 'bg-green-500'}`}></div>
          <span className="font-bold text-sm tracking-widest uppercase">{state}</span>
          {stateDuration !== null && stateDuration !== undefined && (
            <span className="text-slate-500 text-xs">
              {t('status.for', { duration: formatDuration(stateDuration) })}
            </span>
          )}
          <span className="ml-auto flex items-center gap-1">
            {status?.pollerMode !== null && status?.pollerMode !== undefined && (
              <span
                className="bg-slate-700/70 text-slate-400 font-mono px-1.5 py-0.5 rounded text-[0.625rem]"
                title={t('status.pollerTitle')}
              >
                poller {status.pollerMode}
              </span>
            )}
            {data.gear && <span className="bg-slate-700 text-white font-mono font-bold px-2 py-0.5 rounded text-xs">{data.gear}</span>}
          </span>
        </div>

        {/* SOC, ODOMETER, RANGE */}
        <div className="flex justify-between items-end mt-6">
          <div className="flex items-baseline gap-2">
            <span className={`text-6xl font-black ${data.soc < 20 ? 'text-red-500' : 'text-green-400'}`}>
              {Math.round(data.soc)}
            </span>
            <span className="text-2xl font-bold text-slate-500">%</span>
          </div>

          <div className="flex flex-col items-center pb-2 px-2">
             <div className="text-xl font-bold text-white tracking-wide">{formatNumber(data.odometer || 0, locale)} <span className="text-xs text-slate-500 font-normal">km</span></div>
             <div className="text-[0.5rem] text-slate-500 uppercase font-bold tracking-widest">{t('status.odometer')}</div>
          </div>

          <div className="text-right">
            <div className="text-4xl font-bold text-white">
              {Math.round(data.rangeEst || 0)} <span className="text-lg text-slate-500">km</span>
            </div>
            <div className="text-[0.625rem] text-slate-400 uppercase font-bold tracking-tighter">{t('status.estimatedRange')}</div>
          </div>
        </div>
      </div>

      {/* COMPACT METRICS DASHBOARD (Single Row) */}
      <div className="grid grid-cols-3 gap-3">
        <div className="bg-slate-800 p-3 rounded-xl border border-slate-700 text-center">
          <div className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">{t('status.power')}</div>
          <div className="text-lg font-mono font-bold">{(data.power || 0).toFixed(1)} <span className="text-xs">kW</span></div>
        </div>
        <div className="bg-slate-800 p-3 rounded-xl border border-slate-700 text-center">
          <div className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">{t('status.consumption')}</div>
          <div className="text-lg font-mono font-bold">{Math.round(data.consumptionInst || 0)} <span className="text-xs">Wh/km</span></div>
        </div>
        <div className="bg-slate-800 p-3 rounded-xl border border-slate-700 text-center">
          <div className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">{t('status.speed')}</div>
          <div className="text-lg font-mono font-bold">{Math.round(data.speed || 0)} <span className="text-xs">km/h</span></div>
        </div>
      </div>

      {/* TEMPERATURE & VENTILATION */}
      <div className="bg-slate-800 rounded-2xl p-4 border border-slate-700">
        <div className="flex justify-between items-center mb-3">
          <h3 className="text-xs font-black text-slate-500 uppercase">{t('status.climate')}</h3>
          <div className="flex gap-2">
            {data.acStatus && <span className="text-[0.5625rem] bg-blue-900/50 text-blue-300 px-1.5 rounded">AC ON</span>}
            {data.ventMode && <span className="text-[0.5625rem] bg-slate-700 text-slate-400 px-1.5 rounded">{data.ventMode}</span>}
          </div>
        </div>
        <div className="grid grid-cols-5 gap-1">
          {[
            { label: t('status.ambient'), val: data.tempAmbient, icon: '🌍' },
            { label: t('status.cabin'), val: data.insideTemp, icon: '🛋️' },
            { label: t('status.battery'), val: data.tempBattery, icon: '🔋' },
            { label: t('status.motor'), val: data.tempMotor, icon: '⚙️' },
            { label: t('status.charger'), val: data.chargerTemp, icon: '🔌' },
          ].map((temp, i) => (
            <div key={i} className="text-center p-1 bg-slate-900/30 rounded-lg">
              <div className="text-[0.875rem]">{temp.icon}</div>
              <div className="text-[0.625rem] text-white font-bold">
                {temp.val === undefined ? '—' : `${Math.round(temp.val)}°`}
              </div>
              <div className="text-[0.4375rem] text-slate-500 uppercase">{temp.label}</div>
            </div>
          ))}
        </div>
      </div>

      {/* BATTERY & ELECTRICAL */}
      <div className="bg-slate-800 rounded-2xl p-4 border border-slate-700">
        <div className="flex justify-between items-center mb-3">
          <h3 className="text-xs font-black text-slate-500 uppercase">{t('status.batteryCharging')}</h3>
          {charge && (
            <span
              title={charge.evidence.join('\n')}
              className={`text-[0.625rem] px-2 py-0.5 rounded-full font-bold ${
                charge.active ? 'bg-green-500/20 text-green-400' :
                charge.phase === 'charged' ? 'bg-blue-500/20 text-blue-400' :
                charge.phase === 'connected' ? 'bg-teal-500/20 text-teal-300' : 'bg-slate-700 text-slate-400'
              }`}
            >
              {charge.active
                ? t('status.chargeActive')
                : charge.phase === 'charged'
                  ? t('status.chargeDone')
                  : charge.phase === 'connected'
                    ? t('status.chargePlugged')
                    : charge.phase === 'unknown'
                      ? t('status.chargeUnknown')
                      : t('status.chargeNone')}
              {bodyStale && charge.phase !== 'disconnected' ? ` · ${t('status.lastKnown')}` : ''}
            </span>
          )}
        </div>
        {charge && (charge.active || charge.phase === 'connected' || charge.phase === 'charged') && (
          <div className="grid grid-cols-4 gap-1 mb-3 pb-3 border-b border-slate-700/60">
            {[
              { label: t('status.chargePower'), val: charge.chargePowerKw === null ? '—' : `${charge.chargePowerKw.toFixed(2)} kW` },
              { label: t('status.pilot'), val: charge.pilotA === null ? '—' : `${charge.pilotA} A` },
              { label: t('status.grid'), val: charge.gridPowerKw === null ? '—' : `${charge.gridPowerKw.toFixed(2)} kW` },
              { label: t('status.cable'), val: !charge.cableCapacityA ? '—' : `${charge.cableCapacityA} A` },
            ].map((m) => (
              <div key={m.label} className="text-center bg-slate-900/30 rounded-lg py-1">
                <div className="text-[0.6875rem] font-mono font-bold text-green-300">{m.val}</div>
                <div className="text-[0.4375rem] text-slate-500 uppercase">{m.label}</div>
              </div>
            ))}
          </div>
        )}
        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-2">
            <div className="flex justify-between text-xs">
              <span className="text-slate-500">{t('status.soh')}</span>
              <span className="text-green-400 font-bold">
                {data.soh === undefined ? '—' : `${data.soh}%`}
              </span>
            </div>
            <div className="flex justify-between text-xs">
              <span className="text-slate-500">{t('status.voltage')}</span>
              <span className="font-mono">{fmt(data.voltage, 1, 'V')}</span>
            </div>
            <div className="flex justify-between text-xs">
              <span className="text-slate-500">{t('status.current')}</span>
              <span className="font-mono">{fmt(data.current, 1, 'A')}</span>
            </div>
          </div>
          <div className="space-y-2 border-l border-slate-700 pl-4">
            <div className="flex justify-between text-xs font-bold text-blue-300">
              <span className="text-slate-500 font-normal">{t('status.battery12v')}</span>
              <span>{fmt(data.voltage12v, 1, 'V')}</span>
            </div>
            <div className="flex justify-between text-xs">
              <span className="text-slate-500">{t('status.current12v')}</span>
              <span className="font-mono">{fmt(data.current12v, 1, 'A')}</span>
            </div>
          </div>
        </div>
      </div>

      {/* TRIP COMPUTER INFO - COMPACT ROW */}
      <div className="bg-slate-800 rounded-2xl p-4 border border-slate-700 shadow-lg">
        <h3 className="text-xs font-black text-slate-500 uppercase mb-3 flex items-center gap-2">
          <span className="w-1.5 h-3 bg-blue-500 rounded-full"></span> {t('status.trip')}
        </h3>
        <div className="grid grid-cols-3 gap-2 text-center">
           {/* Distance */}
           <div className="flex flex-col items-center">
              <span className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">{t('status.distance')}</span>
              <span className="text-xl font-mono text-white">{(data.tripDistance || 0).toFixed(1)} <span className="text-xs font-sans text-slate-500 font-normal">km</span></span>
           </div>

           {/* Consumption */}
           <div className="flex flex-col items-center border-l border-slate-700/50 pl-2">
              <span className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">{t('status.consumption')}</span>
              <span className="text-xl font-mono text-white">{Math.round(data.tripConsumptionAvg || 0)} <span className="text-xs font-sans text-slate-500 font-normal">Wh/km</span></span>
           </div>

           {/* Total Energy */}
           <div className="flex flex-col items-center border-l border-slate-700/50 pl-2">
              <span className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">{t('status.energyUsed')}</span>
              <span className="text-xl font-mono text-white">{(data.tripEnergyUsed || 0).toFixed(2)} <span className="text-xs font-sans text-slate-500 font-normal">kWh</span></span>
           </div>
        </div>
      </div>

      {/* REAL-TIME MAP INFO */}
      <div className="bg-slate-800 rounded-2xl p-4 border border-slate-700">
        <div className="flex items-center gap-2 mb-2">
          <span className="text-lg">📍</span>
          <span className="text-sm font-bold text-white truncate flex-1">{displayLocation}</span>
          <div className="text-right">
             <div className="text-[0.5625rem] text-slate-500 uppercase">{t('status.elevation')}</div>
             <div className="text-[0.625rem] font-bold">
               {data.gpsFix === false ? '—' : `${Math.round(data.elevation || 0)}m`}
             </div>
          </div>
        </div>
        <div className="flex justify-between text-[0.625rem] text-slate-500 mt-2 pt-2 border-t border-slate-700/50">
          <span>
            {t('status.gps')}:{' '}
            {data.gpsFix === false
              ? t('status.noFix')
              : data.gpsQuality === undefined
                ? '—'
                : `${data.gpsQuality}%`}
          </span>
          <span>{t('status.satellites')}: {data.gpsSats === undefined ? '—' : data.gpsSats}</span>
        </div>
      </div>
    </div>
  );
};

export default StatusCard;
