/**
 * Settings: language, charging tariffs, API tokens, account.
 *
 * Charging locations live in the database (they used to sit in localStorage
 * and were therefore lost when the browser data was cleared). The fallback
 * rate and currency stay local: they are a display preference with no security
 * weight, and the server has no place to put them.
 */

import React, { useEffect, useState } from 'react';
import { api, ApiError, type ChargingLocation } from '../services/api';
import { useAuth } from '../services/auth';
import { formatDate, useI18n } from '../services/i18n';
import { useMapProvider, type MapOverride } from '../services/mapProvider';
import LanguageSwitch from './LanguageSwitch';

const inputClass =
  'w-full bg-slate-900 border border-slate-700 rounded-lg p-3 text-white placeholder-slate-600 focus:ring-2 focus:ring-blue-500 outline-none transition-all';

const hourOptions = Array.from({ length: 25 }, (_, i) => i);

interface SettingsPanelProps {
  locations: ChargingLocation[];
  defaultRate: number;
  currency: string;
  onDefaultChange: (rate: number, currency: string) => void;
  onLocationsChanged: () => Promise<void>;
}

const SettingsPanel: React.FC<SettingsPanelProps> = ({
  locations,
  defaultRate,
  currency,
  onDefaultChange,
  onLocationsChanged,
}) => {
  const { user, signOut } = useAuth();
  const { t, locale } = useI18n();
  const { override, setOverride } = useMapProvider();

  const [newName, setNewName] = useState('');
  const [newFlat, setNewFlat] = useState(true);
  const [newRate, setNewRate] = useState('0.6');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Personal access tokens let an agent read car data from ovmsmate.com.
  const [tokens, setTokens] = useState<import('../services/api').ApiToken[]>([]);
  const [tokenName, setTokenName] = useState('');
  const [mintedToken, setMintedToken] = useState<string | null>(null);

  const loadTokens = async () => {
    try {
      const res = await api.tokens.list();
      setTokens(res.tokens);
    } catch {
      /* a failed list must not break settings */
    }
  };

  useEffect(() => {
    void loadTokens();
  }, []);

  const addLocation = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.locations.create({
        name: newName,
        isFlatRate: newFlat,
        flatRate: newFlat ? Number(newRate) : null,
        currency,
      });
      setNewName('');
      await onLocationsChanged();
      setNotice(t('settings.addedLocation'));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('settings.addFailed'));
    } finally {
      setBusy(false);
    }
  };

  const removeLocation = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.locations.remove(id);
      await onLocationsChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('settings.deleteFailed'));
    } finally {
      setBusy(false);
    }
  };

  const addSegment = async (loc: ChargingLocation, startHour: number, endHour: number, rate: number) => {
    setBusy(true);
    setError(null);
    try {
      // The API has no update endpoint: a segment list is replaced by deleting
      // and recreating the location, which keeps one code path on the server.
      await api.locations.remove(loc.id);
      await api.locations.create({
        name: loc.name,
        lat: loc.lat,
        lng: loc.lng,
        radiusM: loc.radius_m,
        isFlatRate: false,
        flatRate: null,
        currency: loc.currency,
        segments: [
          ...loc.segments.map((s) => ({
            startMin: s.start_min,
            endMin: s.end_min,
            rate: s.rate,
          })),
          { startMin: startHour * 60, endMin: endHour * 60, rate },
        ],
      });
      await onLocationsChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('settings.addSegmentFailed'));
    } finally {
      setBusy(false);
    }
  };

  const createToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    setMintedToken(null);
    try {
      const res = await api.tokens.create(tokenName || 'agent');
      setMintedToken(res.token);
      setTokenName('');
      await loadTokens();
      setNotice(t('settings.tokenCreated'));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('settings.createFailed'));
    } finally {
      setBusy(false);
    }
  };

  const revokeToken = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.tokens.revoke(id);
      await loadTokens();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('settings.revokeFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6 pb-10">
      <h2 className="text-2xl font-bold">{t('settings.title')}</h2>

      {error && (
        <div className="bg-red-950/50 border border-red-500/40 text-red-200 text-sm rounded-lg p-3">
          {error}
        </div>
      )}
      {notice && (
        <div className="bg-blue-950/50 border border-blue-500/40 text-blue-200 text-sm rounded-lg p-3">
          {notice}
        </div>
      )}

      {/* Account */}
      <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-3">
        <h3 className="font-bold text-white">{t('settings.account')}</h3>
        <div className="text-sm text-slate-300">{user?.email}</div>
        <div className="text-xs text-slate-500">
          {user?.emailVerifiedAt ? t('settings.emailVerified') : t('settings.emailUnverified')}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => void signOut()}
            className="text-xs bg-slate-700 hover:bg-slate-600 text-white px-3 py-2 rounded-lg font-bold"
          >
            {t('settings.signOut')}
          </button>
          <LanguageSwitch />
        </div>
      </div>

      {/* Map engine */}
      <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-3">
        <h3 className="font-bold text-white">{t('map.provider.label')}</h3>
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('map.provider.label')}>
          {(['auto', 'tencent', 'leaflet'] as MapOverride[]).map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setOverride(option)}
              aria-pressed={override === option}
              className={`px-3 py-2 rounded-lg text-xs font-bold transition-colors ${
                override === option
                  ? 'bg-blue-600 text-white'
                  : 'bg-slate-700 text-slate-300 hover:bg-slate-600'
              }`}
            >
              {t(`map.provider.${option}`)}
            </button>
          ))}
        </div>
        <p className="text-xs text-slate-500 leading-relaxed">{t('map.provider.hint')}</p>
      </div>

      {/* Tariff */}
      <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-4">
        <h3 className="font-bold text-white">{t('settings.tariff')}</h3>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('settings.currency')}</label>
            <select
              value={currency}
              onChange={(e) => onDefaultChange(defaultRate, e.target.value)}
              className={inputClass}
            >
              <option value="CNY">CNY (¥)</option>
              <option value="USD">USD ($)</option>
              <option value="EUR">EUR (€)</option>
              <option value="GBP">GBP (£)</option>
              <option value="JPY">JPY (¥)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('settings.defaultRate')}</label>
            <input
              type="number"
              step="0.001"
              value={defaultRate}
              onChange={(e) => onDefaultChange(Number(e.target.value), currency)}
              className={inputClass}
            />
          </div>
        </div>

        <div className="space-y-3">
          {locations.map((loc) => (
            <div key={loc.id} className="bg-slate-900/50 border border-slate-700 rounded-xl p-4 space-y-2">
              <div className="flex justify-between items-center">
                <span className="font-bold text-white">{loc.name}</span>
                <button
                  onClick={() => void removeLocation(loc.id)}
                  disabled={busy}
                  className="text-xs text-red-400 hover:text-red-300 disabled:opacity-50"
                >
                  {t('common.delete')}
                </button>
              </div>
              {loc.is_flat_rate ? (
                <div className="text-sm text-slate-300">
                  {t('settings.flatRate', {
                    rate: loc.flat_rate ?? '—',
                    currency: loc.currency,
                  })}
                </div>
              ) : (
                <div className="space-y-1">
                  {loc.segments.map((s) => (
                    <div key={s.id} className="text-xs text-slate-300 font-mono">
                      {String(Math.floor(s.start_min / 60)).padStart(2, '0')}:00 –{' '}
                      {String(Math.floor(s.end_min / 60)).padStart(2, '0')}:00 @ {s.rate}
                    </div>
                  ))}
                  <SegmentAdder onAdd={(sh, eh, r) => void addSegment(loc, sh, eh, r)} disabled={busy} />
                </div>
              )}
            </div>
          ))}
          {locations.length === 0 && (
            <p className="text-xs text-slate-500">
              {t('settings.noLocations')}
            </p>
          )}
        </div>

        <form onSubmit={addLocation} className="space-y-3 pt-3 border-t border-slate-700">
          <div className="text-xs text-slate-400 font-bold">{t('settings.newLocation')}</div>
          <input
            required
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className={inputClass}
            placeholder={t('settings.namePlaceholder')}
          />
          <div className="flex items-center gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                checked={newFlat}
                onChange={() => setNewFlat(true)}
                className="accent-green-500"
              />
              {t('settings.flat')}
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                checked={!newFlat}
                onChange={() => setNewFlat(false)}
                className="accent-blue-500"
              />
              {t('settings.timeOfUse')}
            </label>
          </div>
          {newFlat && (
            <input
              type="number"
              step="0.001"
              value={newRate}
              onChange={(e) => setNewRate(e.target.value)}
              className={inputClass}
              placeholder={t('settings.ratePlaceholder')}
            />
          )}
          <button
            type="submit"
            disabled={busy || !newName}
            className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold px-4 py-2.5 rounded-lg text-sm"
          >
            {t('settings.add')}
          </button>
        </form>
      </div>

      {/* Personal access tokens */}
      <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-4">
        <h3 className="font-bold text-white">{t('settings.tokenTitle')}</h3>
        <p className="text-xs text-slate-500 leading-relaxed">
          {t('settings.tokenDesc')}
          <code className="text-slate-400"> Authorization: Bearer &lt;token&gt; </code>
        </p>

        {mintedToken && (
          <div className="bg-green-950/40 border border-green-500/40 rounded-lg p-3 space-y-2">
            <div className="text-xs text-green-300 font-bold">{t('settings.tokenOnce')}</div>
            <div className="font-mono text-xs text-white break-all select-all">{mintedToken}</div>
            <button
              type="button"
              onClick={() => { void navigator.clipboard?.writeText(mintedToken); setNotice(t('settings.tokenCopied')); }}
              className="text-xs bg-green-700 hover:bg-green-600 text-white px-3 py-1.5 rounded-lg font-bold"
            >
              {t('common.copy')}
            </button>
          </div>
        )}

        <form onSubmit={createToken} className="flex gap-2">
          <input
            value={tokenName}
            onChange={(e) => setTokenName(e.target.value)}
            className={`${inputClass} flex-1`}
            placeholder={t('settings.tokenNamePlaceholder')}
          />
          <button
            type="submit"
            disabled={busy}
            className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold px-4 py-2.5 rounded-lg text-sm whitespace-nowrap"
          >
            {t('settings.generateToken')}
          </button>
        </form>

        <div className="space-y-2">
          {tokens.map((token) => (
            <div key={token.id} className="bg-slate-900/50 border border-slate-700 rounded-xl px-3 py-2 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-bold text-white truncate">{token.name}</div>
                <div className="text-[0.625rem] text-slate-500 font-mono">
                  {token.id.slice(0, 8)}… · {t('settings.tokenCreatedAt', { date: formatDate(token.created_at, locale) })}
                  {token.last_used_at
                    ? ` · ${t('settings.tokenLastUsed', { date: formatDate(token.last_used_at, locale) })}`
                    : ` · ${t('settings.tokenNeverUsed')}`}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void revokeToken(token.id)}
                disabled={busy}
                className="text-xs text-red-400 hover:text-red-300 disabled:opacity-50 shrink-0"
              >
                {t('settings.revoke')}
              </button>
            </div>
          ))}
          {tokens.length === 0 && (
            <p className="text-xs text-slate-500">{t('settings.noTokens')}</p>
          )}
        </div>
      </div>

      <div className="text-center text-xs text-slate-600">{t('settings.footer')}</div>
    </div>
  );
};

const SegmentAdder: React.FC<{
  onAdd: (startHour: number, endHour: number, rate: number) => void;
  disabled: boolean;
}> = ({ onAdd, disabled }) => {
  const { t } = useI18n();
  const [start, setStart] = useState(22);
  const [end, setEnd] = useState(6);
  const [rate, setRate] = useState(0.3);
  return (
    <div className="flex items-center gap-2 pt-1">
      <select
        value={start}
        onChange={(e) => setStart(Number(e.target.value))}
        className="bg-slate-800 border border-slate-700 rounded px-1 text-xs"
      >
        {hourOptions.slice(0, 24).map((h) => (
          <option key={h} value={h}>
            {h}:00
          </option>
        ))}
      </select>
      <span className="text-slate-500 text-xs">–</span>
      <select
        value={end}
        onChange={(e) => setEnd(Number(e.target.value))}
        className="bg-slate-800 border border-slate-700 rounded px-1 text-xs"
      >
        {hourOptions.slice(0, 24).map((h) => (
          <option key={h} value={h}>
            {h}:00
          </option>
        ))}
      </select>
      <input
        type="number"
        step="0.001"
        value={rate}
        onChange={(e) => setRate(Number(e.target.value))}
        className="bg-slate-800 border border-slate-700 rounded w-16 px-1 text-xs"
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => onAdd(start, end, rate)}
        className="text-xs text-blue-400 hover:text-blue-300 disabled:opacity-50 ml-auto"
      >
        {t('settings.addSlot')}
      </button>
    </div>
  );
};

export default SettingsPanel;
