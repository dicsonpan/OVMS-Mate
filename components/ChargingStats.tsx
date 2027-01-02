
import React, { useState, useEffect, useMemo } from 'react';
import { ChargeSession, OvmsConfig } from '../types';
import { AreaChart, Area, ResponsiveContainer, XAxis, YAxis, Tooltip, CartesianGrid } from 'recharts';
import { fetchCharges } from '../services/dataService';
import { calculateSessionBreakdown, calculateSessionCost } from '../services/costCalculator';
import {
  formatDate as fmtDate,
  formatTime as fmtTime,
  useI18n,
} from '../services/i18n';
import { useMapProvider } from '../services/mapProvider';
import { formatCoords, reverseGeocode } from '../services/geocode';

interface ChargingStatsProps {
  vehicleId: string;
  config: OvmsConfig;
}

/** How many sessions to pull, and how many get a power curve. */
const PAGE_SIZE = 50;
const CHART_COUNT = 50;

const ChargingStats: React.FC<ChargingStatsProps> = ({ vehicleId, config }) => {
  const { t } = useI18n();
  const getToday = () => new Date().toISOString().split('T')[0];
  const getFirstDayOfMonth = () => {
    const d = new Date();
    d.setDate(1);
    return d.toISOString().split('T')[0];
  };
  const getMonthsAgo = (months: number) => {
    const d = new Date();
    d.setMonth(d.getMonth() - months);
    return d.toISOString().split('T')[0];
  };

  const [charges, setCharges] = useState<ChargeSession[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Filter States. Default to the current month; older history is one click
  // away via the presets.
  const [startDate, setStartDate] = useState(getFirstDayOfMonth());
  const [endDate, setEndDate] = useState(getToday());

  // Initial Load
  useEffect(() => {
    loadCharges(startDate, endDate);
  }, [vehicleId]);

  const loadCharges = async (start: string, end: string) => {
    setLoading(true);
    setError(null);
    try {
      const newCharges = await fetchCharges({
        vehicleId,
        limit: PAGE_SIZE,
        offset: 0,
        startDate: start || undefined,
        endDate: end || undefined,
        withCharts: CHART_COUNT,
      });
      setCharges(newCharges);
    } catch (err) {
      setCharges([]);
      setError(err instanceof Error ? err.message : t('charging.loadFailed'));
    } finally {
      setLoading(false);
    }
  };

  const handleFilter = () => loadCharges(startDate, endDate);

  const setPreset = (months: number) => {
    const start = getMonthsAgo(months);
    const end = getToday();
    setStartDate(start);
    setEndDate(end);
    loadCharges(start, end);
  };

  const setThisMonth = () => {
    const start = getFirstDayOfMonth();
    const end = getToday();
    setStartDate(start);
    setEndDate(end);
    loadCharges(start, end);
  };

  // --- Calculations ---
  const summary = useMemo(() => {
     // Use the sophisticated calculator for every session
     let totalCost = 0;
     let totalKwh = 0;

     charges.forEach(c => {
       totalKwh += c.addedKwh;
       totalCost += calculateSessionCost(c, config);
     });

     return { totalKwh, totalCost };
  }, [charges, config]);

  const formatCurrency = (val: number) => {
     const currency = config.currency || 'CNY';
     if (currency === 'USD') return `$${val.toFixed(2)}`;
     if (currency === 'EUR') return `€${val.toFixed(2)}`;
     if (currency === 'GBP') return `£${val.toFixed(2)}`;
     if (currency === 'CNY' || currency === 'JPY') return `¥${val.toFixed(2)}`;
     return `${val.toFixed(2)} ${currency}`;
  };

  return (
    <div className="space-y-6 pb-10">
      
      {/* SUMMARY HEADER */}
      <div className="flex justify-between items-end px-1">
        <h3 className="text-2xl font-bold text-white">{t('charging.title')}</h3>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div className="bg-slate-800 p-5 rounded-2xl border border-slate-700 shadow-lg relative overflow-hidden group">
           <div className="absolute right-0 top-0 p-4 opacity-10 group-hover:opacity-20 transition-opacity">
               <svg xmlns="http://www.w3.org/2000/svg" className="h-16 w-16 text-green-400" viewBox="0 0 20 20" fill="currentColor">
                 <path fillRule="evenodd" d="M11.3 1.046A1 1 0 0112 2v5h4a1 1 0 01.82 1.573l-7 10A1 1 0 018 18v-5H4a1 1 0 01-.82-1.573l7-10a1 1 0 011.12-.38z" clipRule="evenodd" />
               </svg>
           </div>
           <div className="text-[0.6875rem] text-slate-400 uppercase font-bold tracking-wider mb-1">{t('charging.totalAdded')}</div>
           <div className="text-3xl font-bold text-green-400">
             {summary.totalKwh.toFixed(1)} <span className="text-sm font-normal text-slate-500">kWh</span>
           </div>
        </div>
        <div className="bg-slate-800 p-5 rounded-2xl border border-slate-700 shadow-lg relative overflow-hidden group">
           <div className="absolute right-0 top-0 p-4 opacity-10 group-hover:opacity-20 transition-opacity">
               <svg xmlns="http://www.w3.org/2000/svg" className="h-16 w-16 text-blue-400" viewBox="0 0 20 20" fill="currentColor">
                 <path d="M4 4a2 2 0 00-2 2v1h16V6a2 2 0 00-2-2H4z" />
                 <path fillRule="evenodd" d="M18 9H2v5a2 2 0 002 2h12a2 2 0 002-2V9zM4 13a1 1 0 011-1h1a1 1 0 110 2H5a1 1 0 01-1-1zm5-1a1 1 0 100 2h1a1 1 0 100-2H9z" clipRule="evenodd" />
               </svg>
           </div>
           <div className="text-[0.6875rem] text-slate-400 uppercase font-bold tracking-wider mb-1">{t('charging.totalCost')}</div>
           <div className="text-3xl font-bold text-white">
             {formatCurrency(summary.totalCost)}
           </div>
           {(!config.costPerKwh && (!config.locations || config.locations.length === 0)) && (
               <div className="text-[0.5625rem] text-orange-400 mt-1">{t('charging.configureCost')}</div>
           )}
        </div>
      </div>

      {/* FILTER BAR */}
      <div className="bg-slate-900/50 p-3 rounded-xl border border-slate-800 flex flex-col gap-3">
         <div className="flex flex-wrap gap-2">
            <button onClick={setThisMonth} className="bg-slate-700 hover:bg-slate-600 text-slate-300 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors">{t('period.thisMonth')}</button>
            <button onClick={() => setPreset(3)} className="bg-slate-700 hover:bg-slate-600 text-slate-300 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors">{t('period.last3')}</button>
            <button onClick={() => setPreset(6)} className="bg-slate-700 hover:bg-slate-600 text-slate-300 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors">{t('period.last6')}</button>
            <button onClick={() => setPreset(12)} className="bg-slate-700 hover:bg-slate-600 text-slate-300 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors">{t('period.last12')}</button>
         </div>
         <div className="flex gap-2 items-center justify-between">
             <div className="flex gap-2 items-center flex-1">
                 <input 
                    type="date" 
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="bg-slate-800 border border-slate-600 rounded-lg px-2 py-1.5 text-xs text-white outline-none focus:border-blue-500 w-full"
                    placeholder="Start Date"
                 />
                 <span className="text-slate-500">-</span>
                 <input 
                    type="date" 
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="bg-slate-800 border border-slate-600 rounded-lg px-2 py-1.5 text-xs text-white outline-none focus:border-blue-500 w-full"
                    placeholder="End Date"
                 />
             </div>
             <button 
                 onClick={handleFilter}
                 className="bg-blue-600 hover:bg-blue-500 text-white px-4 py-1.5 rounded-lg text-xs font-bold transition-colors"
             >
                 {t('drives.filter')}
             </button>
         </div>
      </div>

      <div className="flex justify-between items-center px-1">
        <span className="text-[0.625rem] text-slate-500 uppercase tracking-widest font-bold">
            {t('charging.recent')}{charges.length >= PAGE_SIZE ? ` ${t('charging.capped', { count: PAGE_SIZE })}` : ''}
        </span>
      </div>

      {error && (
        <div className="bg-red-950/50 border border-red-500/40 text-red-200 text-sm rounded-lg p-3">
          {error}
        </div>
      )}

      {loading && <div className="text-center text-slate-500 py-8 text-sm">{t('common.loading')}</div>}

      {charges.length === 0 && !loading && !error && (
        <div className="bg-slate-800/50 border border-dashed border-slate-700 rounded-xl p-10 text-center text-slate-500 text-sm">
          {t('charging.empty')}
        </div>
      )}

      {charges.map(charge => (
        <ChargeCard key={charge.id} charge={charge} config={config} formatCurrency={formatCurrency} />
      ))}


    </div>
  );
};

// --- Sub-component: Individual Charge Card ---
const ChargeCard: React.FC<{ charge: ChargeSession; config: OvmsConfig; formatCurrency: (v: number) => string }> = ({ charge, config, formatCurrency }) => {
    const { t, locale } = useI18n();
    const { provider: mapProvider } = useMapProvider();
    const [displayLocation, setDisplayLocation] = useState(charge.location || t('charging.loadingLocation'));

    // Location Logic: Name -> Coordinates -> Reverse Geocode
    useEffect(() => {
        let cancelled = false;

        // 1. Prefer existing name from v.p.location
        if (charge.location && charge.location.trim() !== '' && charge.location !== 'Unknown') {
            setDisplayLocation(charge.location);
            return;
        }

        // 2. Fallback to Address via Reverse Geocoding, through the map provider
        if (charge.latitude && charge.longitude) {
            setDisplayLocation(formatCoords(charge.latitude, charge.longitude));
            if (mapProvider) {
                void reverseGeocode(charge.latitude, charge.longitude, mapProvider).then((address) => {
                    if (!cancelled && address) setDisplayLocation(address);
                });
            }
        } else {
            setDisplayLocation(t('charging.unknownLocation'));
        }

        return () => {
            cancelled = true;
        };
    }, [charge.location, charge.latitude, charge.longitude, mapProvider, t]);

    const formatTime = (iso: string) => fmtTime(iso, locale);

    // Peak/valley split: prefer the server's persisted breakdown, otherwise
    // mirror the billing rules in the browser. The header cost is always the
    // sum of these rows when a breakdown is shown, so the two can never
    // disagree (a stale server cost used to be paired with a client split).
    const breakdown = useMemo(
      () => charge.costBreakdown ?? calculateSessionBreakdown(charge, config),
      [charge, config],
    );
    const sessionCost = useMemo(
      () =>
        breakdown.length > 0
          ? breakdown.reduce((sum, b) => sum + b.cost, 0)
          : calculateSessionCost(charge, config),
      [charge, config, breakdown],
    );

    // Chart Data Preparation
    const chartData = useMemo(() => {
        if(!charge.chartData) return [];
        return charge.chartData.map((pt, index) => ({
            ...pt,
            relTime: index, 
            displayTime: fmtTime(pt.timestamp, locale)
        }));
    }, [charge.chartData, locale]);

    return (
        <div className="bg-slate-800 rounded-2xl p-6 border border-slate-700 shadow-xl relative overflow-hidden">
          {/* HEADER */}
          <div className="flex justify-between items-start mb-6">
            <div>
              <div className="text-xl font-bold text-white flex items-center gap-2">
                 {displayLocation}
              </div>
              <div className="text-sm text-slate-400 mt-1">
                {fmtDate(charge.date, locale)} &bull; {formatTime(charge.date)}
              </div>
            </div>
            <div className="text-right">
              <div className="text-2xl font-bold text-green-400">+{charge.addedKwh.toFixed(1)} <span className="text-sm text-green-600">kWh</span></div>
              <div className="text-slate-400 font-mono text-sm">{formatCurrency(sessionCost)}</div>
            </div>
          </div>

          {/* CHART AREA */}
          <div className="h-48 w-full bg-slate-900/40 rounded-xl p-0 border border-slate-700/50 mb-4 relative overflow-hidden">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 10, right: 0, left: 0, bottom: 0 }}>
                <defs>
                   <linearGradient id={`gradient-${charge.id}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#22c55e" stopOpacity={0.3}/>
                      <stop offset="95%" stopColor="#22c55e" stopOpacity={0}/>
                   </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                <XAxis dataKey="displayTime" hide />
                <YAxis hide domain={[0, 'auto']} />
                
                <Tooltip 
                  content={({ active, payload }) => {
                      if (active && payload && payload.length) {
                        return (
                          <div className="bg-slate-800/90 border border-slate-600 p-3 rounded-lg shadow-xl backdrop-blur-md">
                            <p className="text-slate-400 text-xs mb-1">
                                {payload[0].payload.displayTime}
                            </p>
                            <p className="text-green-400 font-bold text-lg">
                                {t('charging.power')}: {payload[0].value} kW
                            </p>
                          </div>
                        );
                      }
                      return null;
                  }}
                />
                
                <Area 
                  type="monotone" 
                  dataKey="power" 
                  stroke="#22c55e" 
                  strokeWidth={2}
                  fill={`url(#gradient-${charge.id})`}
                  fillOpacity={1}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
          
          {/* FOOTER STATS */}
          <div className="flex justify-between items-center text-sm">
             <div className="flex gap-6">
                 <div>
                    <span className="text-slate-500 font-bold block mb-0.5">{t('charging.avg')}</span>
                    <span className="text-slate-300 font-mono text-lg">{charge.avgPower.toFixed(1)} kW</span>
                 </div>
                 <div>
                    <span className="text-slate-500 font-bold block mb-0.5">{t('charging.max')}</span>
                    <span className="text-slate-300 font-mono text-lg">{charge.maxPower.toFixed(1)} kW</span>
                 </div>
             </div>

             {/* SoC Badge */}
             <div className="bg-slate-700/50 px-3 py-1.5 rounded-lg border border-slate-600 flex items-center gap-2">
                <span className="text-slate-400 font-bold">{charge.startSoc}%</span>
                <span className="text-slate-600 text-xs">➜</span>
                <span className="text-green-400 font-bold">{charge.endSoc}%</span>
             </div>
          </div>

          {/* Peak/valley tariff split, exactly as the server billed it */}
          {breakdown.length > 0 && (
            <div className="mt-4 pt-3 border-t border-slate-700/60">
              <div className="text-[0.625rem] text-slate-500 uppercase font-bold mb-2">
                {t('charging.breakdown')} · {config.timezone || 'Asia/Shanghai'}
              </div>
              <div className="flex flex-wrap gap-2">
                {breakdown.map((b, i) => (
                  <div key={i} className="bg-slate-900/50 border border-slate-700 rounded-lg px-2 py-1 text-[0.6875rem] font-mono text-slate-300">
                    @{b.rate} · {b.energyKwh.toFixed(2)} kWh · {formatCurrency(b.cost)}
                    <span className="text-slate-500 ml-1">({b.minutes}min)</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
    );
};

export default ChargingStats;
