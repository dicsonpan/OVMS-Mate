/**
 * Vehicle management: create a vehicle, hand out its MQTT credentials, and
 * show the exact OVMS commands to paste into the module console.
 *
 * The password is shown once at creation. Re-reading it later needs the
 * account password again, so a hijacked session alone cannot exfiltrate it.
 */

import React, { useState } from 'react';
import {
  api,
  ApiError,
  type MqttCredentials,
  type OvmsInstructions,
  type Vehicle,
} from '../services/api';
import { formatDateTime, useI18n } from '../services/i18n';

interface Revealed {
  mqtt: MqttCredentials;
  ovmsConfig: OvmsInstructions;
  heading: string;
}

const inputClass =
  'w-full bg-slate-900 border border-slate-700 rounded-lg p-3 text-white placeholder-slate-600 focus:ring-2 focus:ring-blue-500 outline-none transition-all';

const CredentialCard: React.FC<{ revealed: Revealed; onDismiss: () => void }> = ({
  revealed,
  onDismiss,
}) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const { mqtt, ovmsConfig } = revealed;

  return (
    <div className="bg-slate-800 rounded-2xl p-5 border border-blue-500/40 space-y-4">
      <div className="flex justify-between items-start gap-3">
        <h3 className="font-bold text-white">{revealed.heading}</h3>
        <button onClick={onDismiss} className="text-xs text-slate-500 hover:text-slate-300">
          {t('common.close')}
        </button>
      </div>

      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-xs text-slate-500">{t('vehicles.server')}</dt>
          <dd className="font-mono text-white break-all">{mqtt.server}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">{t('vehicles.portTls')}</dt>
          <dd className="font-mono text-white">
            {mqtt.port} / {mqtt.tls ? 'TLS' : t('vehicles.plaintext')}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">{t('vehicles.username')}</dt>
          <dd className="font-mono text-white break-all">{mqtt.username}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">{t('vehicles.password')}</dt>
          <dd className="font-mono text-amber-300 break-all">{mqtt.password}</dd>
        </div>
      </dl>

      {!mqtt.tls && (
        <div className="bg-amber-950/40 border border-amber-500/30 rounded-lg p-3 text-xs text-amber-200 leading-relaxed">
          <strong className="block mb-1">{t('vehicles.plaintextTitle')}</strong>
          {t('vehicles.plaintextBody')}
        </div>
      )}

      <div>
        <div className="flex justify-between items-center mb-1">
          <span className="text-xs text-slate-400">{t('vehicles.runInConsole')}</span>
          <button
            onClick={() => {
              void navigator.clipboard?.writeText(ovmsConfig.command);
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }}
            className="text-xs text-blue-400 hover:text-blue-300"
          >
            {copied ? t('common.copied') : t('vehicles.copyAll')}
          </button>
        </div>
        <pre className="bg-slate-900 border border-slate-700 rounded-lg p-3 text-[0.6875rem] font-mono text-slate-200 overflow-x-auto whitespace-pre">
          {ovmsConfig.command}
        </pre>
        <ul className="text-[0.6875rem] text-slate-500 mt-2 space-y-1">
          {ovmsConfig.notes.map((n, i) => (
            <li key={i}>· {n}</li>
          ))}
        </ul>
      </div>
    </div>
  );
};

interface VehiclePanelProps {
  vehicles: Vehicle[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onChanged: () => Promise<void>;
}

const VehiclePanel: React.FC<VehiclePanelProps> = ({
  vehicles,
  selectedId,
  onSelect,
  onChanged,
}) => {
  const { t, locale } = useI18n();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [revealFor, setRevealFor] = useState<string | null>(null);

  const selected = vehicles.find((v) => v.id === selectedId) ?? null;

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.vehicles.create({ name });
      setRevealed({
        mqtt: res.mqtt,
        ovmsConfig: res.ovmsConfig,
        heading: t('vehicles.created', { name: res.vehicle.name }),
      });
      setName('');
      await onChanged();
      onSelect(res.vehicle.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('vehicles.createFailed'));
    } finally {
      setBusy(false);
    }
  };

  const rotate = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.vehicles.rotateCredentials(id);
      setRevealed({ mqtt: res.mqtt, ovmsConfig: res.ovmsConfig, heading: t('vehicles.rotated') });
      await onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('vehicles.rotateFailed'));
    } finally {
      setBusy(false);
    }
  };

  const reveal = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.vehicles.revealCredentials(id, confirmPassword);
      setRevealed({ mqtt: res.mqtt, ovmsConfig: res.ovmsConfig, heading: t('vehicles.current') });
      setRevealFor(null);
      setConfirmPassword('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('vehicles.verifyFailed'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm(t('vehicles.deleteConfirm'))) return;
    setBusy(true);
    setError(null);
    try {
      await api.vehicles.remove(id);
      await onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('vehicles.deleteFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {revealed && <CredentialCard revealed={revealed} onDismiss={() => setRevealed(null)} />}

      {error && (
        <div className="bg-red-950/50 border border-red-500/40 text-red-200 text-sm rounded-lg p-3">
          {error}
        </div>
      )}

      <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-3">
        <h3 className="font-bold text-white">{t('vehicles.myVehicles')}</h3>
        {vehicles.length === 0 && (
          <p className="text-sm text-slate-500">{t('vehicles.none')}</p>
        )}
        {vehicles.map((v) => (
          <div
            key={v.id}
            className={`rounded-xl p-3 border flex items-center gap-3 ${
              v.id === selectedId
                ? 'bg-blue-950/30 border-blue-500/40'
                : 'bg-slate-900/50 border-slate-700'
            }`}
          >
            <button onClick={() => onSelect(v.id)} className="flex-1 text-left min-w-0">
              <div className="text-sm font-bold text-white truncate">{v.name}</div>
              <div className="text-[0.6875rem] text-slate-500 truncate">
                {v.tenant_id ? t('vehicles.tenant', { id: v.tenant_id }) : t('vehicles.noCredentials')}
                {v.provisioned_at ? ` · ${t('vehicles.provisioned')}` : v.tenant_id ? ` · ${t('vehicles.provisioning')}` : ''}
                {v.last_seen_at ? ` · ${t('vehicles.lastSeen', { time: formatDateTime(v.last_seen_at, locale) })}` : ''}
              </div>
            </button>
            <button
              onClick={() => void remove(v.id)}
              disabled={busy}
              className="text-xs text-red-400 hover:text-red-300 disabled:opacity-50 shrink-0"
            >
              {t('common.delete')}
            </button>
          </div>
        ))}
      </div>

      {selected && (
        <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-3">
          <h3 className="font-bold text-white">{t('vehicles.credentialsFor', { name: selected.name })}</h3>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => setRevealFor(revealFor === selected.id ? null : selected.id)}
              disabled={busy}
              className="text-xs bg-slate-700 hover:bg-slate-600 text-white px-3 py-2 rounded-lg font-bold"
            >
              {t('vehicles.reveal')}
            </button>
            <button
              onClick={() => void rotate(selected.id)}
              disabled={busy}
              className="text-xs bg-amber-600 hover:bg-amber-500 text-white px-3 py-2 rounded-lg font-bold"
            >
              {t('vehicles.rotate')}
            </button>
          </div>

          {revealFor === selected.id && (
            <div className="space-y-2 pt-2 border-t border-slate-700">
              <label className="block text-xs text-slate-400">{t('vehicles.confirmIdentity')}</label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className={inputClass}
                placeholder={t('vehicles.passwordPlaceholder')}
              />
              <button
                onClick={() => void reveal(selected.id)}
                disabled={busy || !confirmPassword}
                className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-bold px-4 py-2 rounded-lg"
              >
                {t('vehicles.confirmShow')}
              </button>
            </div>
          )}
        </div>
      )}

      <form onSubmit={create} className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-3">
        <h3 className="font-bold text-white">{t('vehicles.addTitle')}</h3>
        <div>
          <label className="block text-sm text-slate-300 mb-1">{t('vehicles.nameLabel')}</label>
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputClass}
            placeholder={t('vehicles.namePlaceholder')}
          />
        </div>
        <button
          type="submit"
          disabled={busy || !name}
          className="w-full bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold py-3 rounded-lg transition-colors shadow-lg"
        >
          {busy ? t('common.busy') : t('vehicles.create')}
        </button>
      </form>
    </div>
  );
};

export default VehiclePanel;
