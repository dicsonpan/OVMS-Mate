/**
 * OVMS Mate -- application shell.
 *
 * Three gates, in order: sign in, then beta approval, then the app itself.
 * An administrator skips the second one because their job is to review the
 * queue, not to wait in it.
 *
 * Live data comes from a WebSocket to the vehicle's Durable Object, with a
 * slow REST poll behind it. The poll is not redundancy for its own sake: the
 * broker host reaches Cloudflare over a long, lossy path, so a socket that
 * silently stopped delivering would otherwise leave a frozen dashboard with no
 * indication anything was wrong.
 *
 * `I18nProvider` wraps everything so the locale (and with it the map provider)
 * is resolved once, before the first render.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Layout from './components/Layout';
import StatusCard from './components/StatusCard';
import DriveList from './components/DriveList';
import ChargingStats from './components/ChargingStats';
import LiveMap from './components/LiveMap';
import AuthScreen from './components/AuthScreen';
import BetaGate from './components/BetaGate';
import AdminPanel from './components/AdminPanel';
import VehiclePanel from './components/VehiclePanel';
import SettingsPanel from './components/SettingsPanel';
import FreshnessBanner from './components/FreshnessBanner';
import BrandLogo from './components/BrandLogo';
import { AuthProvider, useAuth } from './services/auth';
import { I18nProvider, useI18n } from './services/i18n';
import { api, openStream, type ChargingLocation, type Vehicle } from './services/api';
import { fetchDrivePath, fetchLatestTelemetry } from './services/dataService';
import { toTelemetryFromStream } from './services/adapters';
import type { DriveSession, OvmsConfig, TelemetryData } from './types';

const VEHICLE_STORAGE_KEY = 'ovmsmate:vehicle';
const TARIFF_STORAGE_KEY = 'ovmsmate:tariff';
/** Safety-net poll behind the WebSocket. */
const POLL_INTERVAL_MS = 30_000;

const App: React.FC = () => (
  <I18nProvider>
    <AuthProvider>
      <Root />
    </AuthProvider>
  </I18nProvider>
);

const Root: React.FC = () => {
  const { loading, user, role, beta } = useAuth();
  const { t } = useI18n();

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-500 flex items-center justify-center text-sm">
        {t('app.loading')}
      </div>
    );
  }
  if (!user) return <AuthScreen />;
  // An administrator needs the review queue even if they never applied.
  if (beta !== 'approved' && role !== 'admin') return <BetaGate />;
  return <Shell />;
};

const Shell: React.FC = () => {
  const { role } = useAuth();
  const { t } = useI18n();

  const [activeTab, setActiveTab] = useState('dashboard');
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(
    () => localStorage.getItem(VEHICLE_STORAGE_KEY) || null,
  );
  const [vehiclesError, setVehiclesError] = useState<string | null>(null);

  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null);
  const [streamState, setStreamState] = useState<'connecting' | 'open' | 'closed'>('connecting');
  const [selectedDrive, setSelectedDrive] = useState<DriveSession | null>(null);

  const [locations, setLocations] = useState<ChargingLocation[]>([]);
  const [defaultRate, setDefaultRate] = useState(0.6);
  const [currency, setCurrency] = useState('CNY');

  // --- vehicles ------------------------------------------------------------
  const loadVehicles = useCallback(async () => {
    try {
      const res = await api.vehicles.list();
      setVehicles(res.vehicles);
      setVehiclesError(null);
      setSelectedId((prev) => {
        if (prev && res.vehicles.some((v) => v.id === prev)) return prev;
        return res.vehicles[0]?.id ?? null;
      });
    } catch (err) {
      setVehiclesError(err instanceof Error ? err.message : t('app.vehiclesError'));
    }
  }, [t]);

  useEffect(() => {
    void loadVehicles();
  }, [loadVehicles]);

  useEffect(() => {
    if (selectedId) localStorage.setItem(VEHICLE_STORAGE_KEY, selectedId);
    else localStorage.removeItem(VEHICLE_STORAGE_KEY);
  }, [selectedId]);

  // --- tariffs -------------------------------------------------------------
  const loadLocations = useCallback(async () => {
    try {
      const res = await api.locations.list();
      setLocations(res.locations);
    } catch {
      // A missing tariff table should not blank the dashboard.
    }
  }, []);

  useEffect(() => {
    void loadLocations();
    try {
      const saved = localStorage.getItem(TARIFF_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as { defaultRate?: number; currency?: string };
        if (typeof parsed.defaultRate === 'number') setDefaultRate(parsed.defaultRate);
        if (typeof parsed.currency === 'string') setCurrency(parsed.currency);
      }
    } catch {
      /* keep defaults */
    }
  }, [loadLocations]);

  const tariffConfig: OvmsConfig = useMemo(
    () => ({
      vehicleId: selectedId ?? '',
      vehicleName: vehicles.find((v) => v.id === selectedId)?.name,
      costPerKwh: defaultRate,
      currency,
      timezone: vehicles.find((v) => v.id === selectedId)?.timezone ?? 'Asia/Shanghai',
      locations: locations.map((l) => ({
        id: l.id,
        name: l.name,
        isFlatRate: l.is_flat_rate === 1,
        flatRate: l.flat_rate ?? undefined,
        timeSlots: l.segments.map((s) => ({
          startHour: s.start_min / 60,
          endHour: s.end_min / 60,
          rate: s.rate,
        })),
      })),
    }),
    [selectedId, vehicles, defaultRate, currency, locations],
  );

  // --- live telemetry ------------------------------------------------------
  useEffect(() => {
    setTelemetry(null);
    setStreamState('connecting');
    if (!selectedId) return;

    let cancelled = false;

    const poll = async () => {
      try {
        const res = await fetchLatestTelemetry(selectedId);
        if (!cancelled) setTelemetry(res.telemetry);
      } catch {
        /* the banner already reports a dead stream; a failed poll is not fatal */
      }
    };

    void poll();
    const timer = setInterval(() => void poll(), POLL_INTERVAL_MS);

    const close = openStream(
      selectedId,
      (frame) => {
        const next = toTelemetryFromStream(frame);
        if (next && !cancelled) setTelemetry(next);
      },
      (connected) => {
        if (!cancelled) setStreamState(connected ? 'open' : 'closed');
      },
    );

    return () => {
      cancelled = true;
      clearInterval(timer);
      close();
    };
  }, [selectedId]);

  const handleViewDriveMap = async (drive: DriveSession) => {
    setSelectedDrive(drive);
    setActiveTab('map');
    if (!selectedId || drive.path.length > 0) return;
    try {
      const path = await fetchDrivePath(selectedId, drive.id);
      setSelectedDrive({ ...drive, path });
    } catch {
      /* the map still shows the car's current position */
    }
  };

  const selectedVehicle = vehicles.find((v) => v.id === selectedId) ?? null;

  const renderContent = () => {
    switch (activeTab) {
      case 'dashboard':
        return (
          <div className="p-4 space-y-4 max-w-lg mx-auto">
            <div className="flex items-center justify-between">
              <BrandLogo size="sm" />
            </div>
            <FreshnessBanner freshness={telemetry?.freshness} streamState={streamState} />

            {vehiclesError && (
              <div className="bg-red-950/50 border border-red-500/40 text-red-200 text-sm rounded-lg p-3">
                {vehiclesError}
              </div>
            )}

            {!selectedVehicle && !vehiclesError && (
              <div className="bg-slate-800 rounded-2xl p-6 border border-slate-700 text-center space-y-3">
                <p className="text-sm text-slate-400">{t('app.noVehicles')}</p>
                <button
                  onClick={() => setActiveTab('vehicles')}
                  className="bg-blue-600 hover:bg-blue-500 text-white font-bold px-4 py-2.5 rounded-lg text-sm"
                >
                  {t('app.addVehicle')}
                </button>
              </div>
            )}

            {telemetry && <StatusCard data={telemetry} vehicleName={selectedVehicle?.name} />}

            {telemetry && telemetry.latitude !== 0 && (
              <div
                className="bg-slate-800 rounded-xl h-48 overflow-hidden relative border border-slate-700 shadow-md"
                onClick={() => {
                  setSelectedDrive(null);
                  setActiveTab('map');
                }}
              >
                <div className="absolute top-2 left-2 z-10 bg-slate-900/80 px-2 py-1 rounded text-xs font-bold text-white pointer-events-none">
                  {t('app.currentLocation')}
                </div>
                <LiveMap telemetry={telemetry} />
                <div className="absolute inset-0 bg-transparent cursor-pointer z-20" />
              </div>
            )}

            {telemetry && telemetry.latitude === 0 && (
              <div className="bg-slate-800 rounded-xl p-4 border border-slate-700 text-center">
                <p className="text-sm text-slate-400">{t('app.noPosition')}</p>
                <p className="text-xs text-slate-500 mt-1">
                  {telemetry.gpsSats !== undefined
                    ? t('app.noPositionSats', { count: telemetry.gpsSats })
                    : t('app.noPositionUnknown')}
                </p>
              </div>
            )}
          </div>
        );

      case 'map':
        return (
          <div className="h-full w-full relative">
            {telemetry && telemetry.latitude !== 0 ? (
              <LiveMap telemetry={telemetry} activeDrive={selectedDrive} />
            ) : (
              <div className="h-full flex flex-col items-center justify-center gap-2 text-slate-500 text-sm px-6 text-center">
                <span>{t('app.noPositionData')}</span>
                {telemetry && (
                  <span className="text-xs text-slate-600">
                    {telemetry.gpsSats !== undefined
                      ? t('app.noPositionSats', { count: telemetry.gpsSats })
                      : t('app.noPositionUnknown')}
                  </span>
                )}
              </div>
            )}
          </div>
        );

      case 'drives':
        return (
          <div className="p-4 max-w-lg mx-auto">
            {selectedId ? (
              <DriveList vehicleId={selectedId} onViewMap={handleViewDriveMap} />
            ) : (
              <div className="text-center text-slate-500 py-10 text-sm">
                {t('app.addVehicleFirst')}
              </div>
            )}
          </div>
        );

      case 'charging':
        return (
          <div className="p-4 max-w-lg mx-auto">
            {selectedId ? (
              <ChargingStats vehicleId={selectedId} config={tariffConfig} />
            ) : (
              <div className="text-center text-slate-500 py-10 text-sm">
                {t('app.addVehicleFirst')}
              </div>
            )}
          </div>
        );

      case 'vehicles':
        return (
          <div className="p-4 max-w-lg mx-auto pb-10">
            <h2 className="text-2xl font-bold mb-4">{t('app.vehicles')}</h2>
            <VehiclePanel
              vehicles={vehicles}
              selectedId={selectedId}
              onSelect={setSelectedId}
              onChanged={loadVehicles}
            />
          </div>
        );

      case 'settings':
        return (
          <div className="p-4 max-w-lg mx-auto">
            <SettingsPanel
              locations={locations}
              defaultRate={defaultRate}
              currency={currency}
              onDefaultChange={(rate, cur) => {
                setDefaultRate(rate);
                setCurrency(cur);
                localStorage.setItem(
                  TARIFF_STORAGE_KEY,
                  JSON.stringify({ defaultRate: rate, currency: cur }),
                );
              }}
              onLocationsChanged={loadLocations}
            />
          </div>
        );

      case 'admin':
        return <AdminPanel />;

      default:
        return null;
    }
  };

  return (
    <Layout activeTab={activeTab} onTabChange={setActiveTab} showAdmin={role === 'admin'}>
      {renderContent()}
    </Layout>
  );
};

export default App;
