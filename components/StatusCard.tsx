
import React, { useState, useEffect } from 'react';
import { VehicleState, TelemetryData } from '../types';

interface StatusCardProps {
  data: TelemetryData;
  vehicleName?: string;
}

// TeslaMate-style duration format: HH:MM
const formatDuration = (seconds: number | null | undefined) => {
  if (!seconds && seconds !== 0) return '--:--';
  const h = Math.floor((seconds as number) / 3600);
  const m = Math.floor(((seconds as number) % 3600) / 60);
  return `${h}:${m.toString().padStart(2, '0')}`;
};

const StatusCard: React.FC<StatusCardProps> = ({ data, vehicleName }) => {
  const [displayLocation, setDisplayLocation] = useState<string>('Locating...');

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

    // 1. Priority: Use OVMS Location Name if defined (e.g. "Home", "Office")
    if (data.locationName && data.locationName.trim() !== '') {
      setDisplayLocation(data.locationName);
      return;
    }

    // 2. Fallback: Use Coordinates to fetch address (Reverse Geocoding)
    if (data.latitude && data.longitude) {
      // Using OpenStreetMap Nominatim (Free, no key required for low volume)
      const fetchAddress = async () => {
        try {
          const res = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=json&lat=${data.latitude}&lon=${data.longitude}&zoom=18&addressdetails=1`,
            { headers: { 'User-Agent': 'OVMS-Mate/1.0' } }
          );
          if (!res.ok) throw new Error('Geocoding failed');
          
          const json = await res.json();
          if (json.address) {
            const { road, house_number, suburb, city, town, village, residential, pedestrian } = json.address;
            
            // Construct address: "Road 123, City"
            const streetName = road || pedestrian || residential || '';
            const streetNum = house_number ? ` ${house_number}` : '';
            const areaName = city || town || village || suburb || '';
            
            let fullAddr = '';
            if (streetName) fullAddr += `${streetName}${streetNum}`;
            
            // If we have both street and area, add comma. If only area (e.g. in a park), just area.
            if (fullAddr && areaName) fullAddr += `, ${areaName}`;
            else if (!fullAddr && areaName) fullAddr = areaName;

            setDisplayLocation(fullAddr || `${data.latitude.toFixed(5)}, ${data.longitude.toFixed(5)}`);
          }
        } catch (error) {
          // If fetch fails, fallback to coordinates
          setDisplayLocation(`${data.latitude.toFixed(5)}, ${data.longitude.toFixed(5)}`);
        }
      };
      
      fetchAddress();
    } else {
        // The server withholds coordinates when the module has no GNSS fix, so
        // this is a real "we do not know where the car is", not a lookup that
        // failed. Say which one it is.
        setDisplayLocation(data.gpsFix === false ? '无 GPS 定位' : '位置未知');
    }
  }, [data?.locationName, data?.latitude, data?.longitude]);

  if (!data) return null;

  // The server derives the whole verdict (activity, lock, doors, charging)
  // from the raw i3 metrics in worker/status.ts. Recomputing any of it in the
  // browser is what produced the old false "CHARGING" badge: `v.c.charging` is
  // a retained metric on this firmware and stayed "yes" for six hours after the
  // cable was unplugged.
  const status = data.status;
  const stale = data.freshness ? !data.freshness.live : false;
  const bodyStale = status?.bodyStale ?? stale;

  const activityLabel: Record<string, string> = {
    driving: VehicleState.Driving,
    charging: VehicleState.Charging,
    connected: 'Plugged In',
    parked: VehicleState.Parked,
    asleep: VehicleState.Asleep,
    offline: VehicleState.Offline,
  };
  const state = status ? activityLabel[status.activity] ?? VehicleState.Parked
    : stale ? VehicleState.Asleep : (data.driveTime > 1 || data.speed > 0) ? VehicleState.Driving : VehicleState.Parked;
  const stateDuration = status
    ? status.stateDurationS
    : stale ? (data.freshness?.ageSeconds ?? null) : data.driveTime > 1 || data.speed > 0 ? data.driveTime : data.parkTime;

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
  const doorEntries: Array<{ key: keyof NonNullable<typeof status>['doors']; label: string; icon: string }> = [
    { key: 'fl', label: 'Door FL', icon: '🚪' },
    { key: 'fr', label: 'Door FR', icon: '🚪' },
    { key: 'rl', label: 'Door RL', icon: '🚪' },
    { key: 'rr', label: 'Door RR', icon: '🚪' },
    { key: 'hood', label: 'Hood', icon: '🚘' },
    { key: 'trunk', label: 'Trunk', icon: '📦' },
    { key: 'chargePort', label: 'Charge Port', icon: '🔌' },
  ];
  const openDoorBadges = status
    ? doorEntries.filter((d) => status.doors[d.key] === true)
    : [
        { key: 'fl' as const, label: 'Door FL', icon: '🚪', val: data.doorFL },
        { key: 'fr' as const, label: 'Door FR', icon: '🚪', val: data.doorFR },
        { key: 'rl' as const, label: 'Door RL', icon: '🚪', val: data.doorRL },
        { key: 'rr' as const, label: 'Door RR', icon: '🚪', val: data.doorRR },
        { key: 'hood' as const, label: 'Hood', icon: '🚘', val: data.doorHood },
        { key: 'trunk' as const, label: 'Trunk', icon: '📦', val: data.doorTrunk },
        { key: 'chargePort' as const, label: 'Charge Port', icon: '🔌', val: data.doorChargePort },
      ].filter((d) => d.val === true);
  const locked = status?.locked ?? (data.locked === undefined ? null : data.locked);

  return (
    <div className="space-y-4">
      {/* MAIN CARD: Vehicle Name, Status, SOC, Odometer, Range */}
      <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 shadow-xl">
        <div className="flex justify-between items-center mb-4">
          <h2 className="text-2xl font-bold text-white tracking-tight">
            {vehicleName || data.vehicleId || 'My BMW i3'}
          </h2>
          <div className="flex flex-wrap gap-1 justify-end max-w-[55%]">
            {locked !== null && (
              <div
                title={bodyStale ? '车辆休眠中，这是最后一次上报的状态' : undefined}
                className={`px-2 py-1 rounded-md text-[0.625rem] flex items-center gap-1 border border-slate-600 ${
                  bodyStale ? 'bg-slate-700/50 text-slate-400' : locked ? 'bg-slate-700' : 'bg-red-500 animate-pulse'
                }`}
              >
                <span>{locked ? '🔒' : '🔓'}</span>
                <span className="font-bold text-slate-300 uppercase">{locked ? 'Locked' : 'Unlocked'}</span>
                {bodyStale && <span className="text-slate-500 normal-case">· 最后已知</span>}
              </div>
            )}
            {openDoorBadges.map((s) => (
              <div
                key={s.key}
                title={bodyStale ? '车辆休眠中，这是最后一次上报的状态' : undefined}
                className={`px-2 py-1 rounded-md text-[0.625rem] flex items-center gap-1 border border-slate-600 ${
                  bodyStale ? 'bg-slate-700/50 text-slate-400' : 'bg-red-500/80'
                }`}
              >
                <span>{s.icon}</span>
                <span className="font-bold text-slate-200 uppercase">{s.label}</span>
                {bodyStale && <span className="text-slate-500 normal-case">· 最后已知</span>}
              </div>
            ))}
          </div>
        </div>

        {/* DRIVE STATE & DURATION */}
        <div className="flex items-center gap-3 bg-slate-900/40 p-3 rounded-xl border border-slate-700/50">
          <div className={`w-3 h-3 rounded-full ${dotColor[status?.activity ?? ''] ?? 'bg-green-500'}`}></div>
          <span className="font-bold text-sm tracking-widest uppercase">{state}</span>
          {stateDuration !== null && stateDuration !== undefined && (
            <span className="text-slate-500 text-xs">for {formatDuration(stateDuration)}</span>
          )}
          <span className="ml-auto flex items-center gap-1">
            {status?.pollerMode !== null && status?.pollerMode !== undefined && (
              <span className="bg-slate-700/70 text-slate-400 font-mono px-1.5 py-0.5 rounded text-[0.625rem]" title="xi3.s.pollermode：0 休眠 / 1 唤醒 / 2 可行驶 / 3 充电">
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
             <div className="text-xl font-bold text-white tracking-wide">{Math.round(data.odometer || 0).toLocaleString()} <span className="text-xs text-slate-500 font-normal">km</span></div>
             <div className="text-[0.5rem] text-slate-500 uppercase font-bold tracking-widest">Odometer</div>
          </div>

          <div className="text-right">
            <div className="text-4xl font-bold text-white">
              {Math.round(data.rangeEst || 0)} <span className="text-lg text-slate-500">km</span>
            </div>
            <div className="text-[0.625rem] text-slate-400 uppercase font-bold tracking-tighter">Estimated Range</div>
          </div>
        </div>
      </div>

      {/* COMPACT METRICS DASHBOARD (Single Row) */}
      <div className="grid grid-cols-3 gap-3">
        <div className="bg-slate-800 p-3 rounded-xl border border-slate-700 text-center">
          <div className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">Power</div>
          <div className="text-lg font-mono font-bold">{(data.power || 0).toFixed(1)} <span className="text-xs">kW</span></div>
        </div>
        <div className="bg-slate-800 p-3 rounded-xl border border-slate-700 text-center">
          <div className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">Consumption</div>
          <div className="text-lg font-mono font-bold">{Math.round(data.consumptionInst || 0)} <span className="text-xs">Wh/km</span></div>
        </div>
        <div className="bg-slate-800 p-3 rounded-xl border border-slate-700 text-center">
          <div className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">Speed</div>
          <div className="text-lg font-mono font-bold">{Math.round(data.speed || 0)} <span className="text-xs">km/h</span></div>
        </div>
      </div>

      {/* TEMPERATURE & VENTILATION */}
      <div className="bg-slate-800 rounded-2xl p-4 border border-slate-700">
        <div className="flex justify-between items-center mb-3">
          <h3 className="text-xs font-black text-slate-500 uppercase">Climate & Temps</h3>
          <div className="flex gap-2">
            {data.acStatus && <span className="text-[0.5625rem] bg-blue-900/50 text-blue-300 px-1.5 rounded">AC ON</span>}
            {data.ventMode && <span className="text-[0.5625rem] bg-slate-700 text-slate-400 px-1.5 rounded">{data.ventMode}</span>}
          </div>
        </div>
        <div className="grid grid-cols-5 gap-1">
          {[
            { label: 'Ambient', val: data.tempAmbient, icon: '🌍' },
            { label: 'Cabin', val: data.insideTemp, icon: '🛋️' },
            { label: 'Battery', val: data.tempBattery, icon: '🔋' },
            { label: 'Motor', val: data.tempMotor, icon: '⚙️' },
            { label: 'Charger', val: data.chargerTemp, icon: '🔌' },
          ].map((t, i) => (
            <div key={i} className="text-center p-1 bg-slate-900/30 rounded-lg">
              <div className="text-[0.875rem]">{t.icon}</div>
              <div className="text-[0.625rem] text-white font-bold">
                {t.val === undefined ? '—' : `${Math.round(t.val)}°`}
              </div>
              <div className="text-[0.4375rem] text-slate-500 uppercase">{t.label}</div>
            </div>
          ))}
        </div>
      </div>

      {/* BATTERY & ELECTRICAL */}
      <div className="bg-slate-800 rounded-2xl p-4 border border-slate-700">
        <div className="flex justify-between items-center mb-3">
          <h3 className="text-xs font-black text-slate-500 uppercase">Battery & Charging</h3>
          {charge && (
            <span
              title={charge.evidence.join('\n')}
              className={`text-[0.625rem] px-2 py-0.5 rounded-full font-bold ${
                charge.active ? 'bg-green-500/20 text-green-400' :
                charge.phase === 'charged' ? 'bg-blue-500/20 text-blue-400' :
                charge.phase === 'connected' ? 'bg-teal-500/20 text-teal-300' : 'bg-slate-700 text-slate-400'
              }`}
            >
              {charge.active ? 'CHARGING' : charge.phase === 'charged' ? 'CHARGED' :
               charge.phase === 'connected' ? 'PLUGGED IN' : charge.phase === 'unknown' ? '充电状态未知' : 'NOT PLUGGED'}
              {bodyStale && charge.phase !== 'disconnected' ? ' · 最后已知' : ''}
            </span>
          )}
        </div>
        {charge && (charge.active || charge.phase === 'connected' || charge.phase === 'charged') && (
          <div className="grid grid-cols-4 gap-1 mb-3 pb-3 border-b border-slate-700/60">
            {[
              { label: 'Charge Power', val: charge.chargePowerKw === null ? '—' : `${charge.chargePowerKw.toFixed(2)} kW` },
              { label: 'Pilot', val: charge.pilotA === null ? '—' : `${charge.pilotA} A` },
              { label: 'Grid', val: charge.gridPowerKw === null ? '—' : `${charge.gridPowerKw.toFixed(2)} kW` },
              { label: 'Cable', val: !charge.cableCapacityA ? '—' : `${charge.cableCapacityA} A` },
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
              <span className="text-slate-500">SoH</span>
              <span className="text-green-400 font-bold">
                {data.soh === undefined ? '—' : `${data.soh}%`}
              </span>
            </div>
            <div className="flex justify-between text-xs">
              <span className="text-slate-500">Voltage</span>
              <span className="font-mono">{fmt(data.voltage, 1, 'V')}</span>
            </div>
            <div className="flex justify-between text-xs">
              <span className="text-slate-500">Current</span>
              <span className="font-mono">{fmt(data.current, 1, 'A')}</span>
            </div>
          </div>
          <div className="space-y-2 border-l border-slate-700 pl-4">
            <div className="flex justify-between text-xs font-bold text-blue-300">
              <span className="text-slate-500 font-normal">12V Battery</span>
              <span>{fmt(data.voltage12v, 1, 'V')}</span>
            </div>
            <div className="flex justify-between text-xs">
              <span className="text-slate-500">12V Current</span>
              <span className="font-mono">{fmt(data.current12v, 1, 'A')}</span>
            </div>
          </div>
        </div>
      </div>

      {/* TRIP COMPUTER INFO - COMPACT ROW */}
      <div className="bg-slate-800 rounded-2xl p-4 border border-slate-700 shadow-lg">
        <h3 className="text-xs font-black text-slate-500 uppercase mb-3 flex items-center gap-2">
          <span className="w-1.5 h-3 bg-blue-500 rounded-full"></span> Trip Computer Info
        </h3>
        <div className="grid grid-cols-3 gap-2 text-center">
           {/* Distance */}
           <div className="flex flex-col items-center">
              <span className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">Distance</span>
              <span className="text-xl font-mono text-white">{(data.tripDistance || 0).toFixed(1)} <span className="text-xs font-sans text-slate-500 font-normal">km</span></span>
           </div>

           {/* Consumption */}
           <div className="flex flex-col items-center border-l border-slate-700/50 pl-2">
              <span className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">Consumption</span>
              <span className="text-xl font-mono text-white">{Math.round(data.tripConsumptionAvg || 0)} <span className="text-xs font-sans text-slate-500 font-normal">Wh/km</span></span>
           </div>

           {/* Total Energy */}
           <div className="flex flex-col items-center border-l border-slate-700/50 pl-2">
              <span className="text-[0.625rem] text-slate-500 uppercase font-bold mb-1">Energy Used</span>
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
             <div className="text-[0.5625rem] text-slate-500 uppercase">Elevation</div>
             <div className="text-[0.625rem] font-bold">
               {data.gpsFix === false ? '—' : `${Math.round(data.elevation || 0)}m`}
             </div>
          </div>
        </div>
        <div className="flex justify-between text-[0.625rem] text-slate-500 mt-2 pt-2 border-t border-slate-700/50">
          <span>
            GPS:{' '}
            {data.gpsFix === false
              ? '无定位'
              : data.gpsQuality === undefined
                ? '—'
                : `${data.gpsQuality}%`}
          </span>
          <span>Satellites: {data.gpsSats === undefined ? '—' : data.gpsSats}</span>
        </div>
      </div>
    </div>
  );
};

export default StatusCard;
