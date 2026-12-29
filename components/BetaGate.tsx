/**
 * Closed-beta gate.
 *
 * Shown to anyone who is signed in but not yet approved. What they can do here
 * depends on where they are:
 *
 *   none / rejected -> the application form
 *   pending         -> a status card
 *   approved        -> never rendered; the caller moves on
 *
 * An unverified mailbox is called out explicitly, because until the mail
 * transport is configured the only way to verify is a link an administrator
 * hands over by hand.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type BetaApplication } from '../services/api';
import { useAuth } from '../services/auth';
import { useI18n } from '../services/i18n';
import BrandLogo from './BrandLogo';
import LanguageSwitch from './LanguageSwitch';

const inputClass =
  'w-full bg-slate-900 border border-slate-700 rounded-lg p-3 text-white placeholder-slate-600 focus:ring-2 focus:ring-blue-500 outline-none transition-all';

const BetaGate: React.FC = () => {
  const { user, beta, emailAvailable, refresh, signOut } = useAuth();
  const { t } = useI18n();
  const [application, setApplication] = useState<BetaApplication | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [vehicleModel, setVehicleModel] = useState('');
  const [ovmsModule, setOvmsModule] = useState('');
  const [contact, setContact] = useState('');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api.beta.status();
      setApplication(res.application);
      if (res.application) {
        setVehicleModel(res.application.vehicle_model ?? '');
        setOvmsModule(res.application.ovms_module ?? '');
        setContact(res.application.contact ?? '');
        setNote(res.application.note ?? '');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('beta.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.beta.apply({ vehicleModel, ovmsModule, contact, note: note || undefined });
      setNotice(t('beta.submitted'));
      await load();
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('beta.submitFailed'));
    } finally {
      setBusy(false);
    }
  };

  const unverified = !user?.emailVerifiedAt;

  return (
    <div className="min-h-screen bg-slate-900 text-slate-100 p-4">
      <div className="max-w-lg mx-auto space-y-6 py-8">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="flex items-center gap-2">
              <BrandLogo size="sm" />
              <span className="text-sm text-slate-400 font-medium">{t('beta.badge')}</span>
            </h1>
            <p className="text-sm text-slate-400 mt-1">{user?.email}</p>
          </div>
          <div className="flex flex-col items-end gap-2 shrink-0">
            <button
              onClick={() => void signOut()}
              className="text-xs text-slate-500 hover:text-slate-300"
            >
              {t('beta.signOut')}
            </button>
            <LanguageSwitch />
          </div>
        </div>

        {unverified && (
          <div className="bg-amber-950/40 border border-amber-500/30 rounded-xl p-4 text-sm text-amber-200 space-y-2">
            <strong className="block">{t('beta.unverifiedTitle')}</strong>
            <p className="text-xs leading-relaxed">
              {emailAvailable ? t('beta.unverifiedMail') : t('beta.unverifiedNoMail')}
            </p>
          </div>
        )}

        {beta === 'pending' && (
          <div className="bg-slate-800 rounded-2xl p-6 border border-slate-700 space-y-3">
            <div className="flex items-center gap-2">
              <span className="h-2.5 w-2.5 rounded-full bg-amber-400 animate-pulse" />
              <h2 className="font-bold">{t('beta.pendingTitle')}</h2>
            </div>
            <p className="text-sm text-slate-400 leading-relaxed">
              {t('beta.pendingBody')}
            </p>
            {application && (
              <dl className="text-xs text-slate-400 space-y-1 pt-2 border-t border-slate-700">
                <div>{t('beta.model')}：{application.vehicle_model}</div>
                <div>{t('beta.module')}：{application.ovms_module}</div>
                <div>{t('beta.contact')}：{application.contact}</div>
                {application.note && <div>{t('beta.note')}：{application.note}</div>}
              </dl>
            )}
            <button
              onClick={() => void load()}
              className="text-xs text-blue-400 hover:text-blue-300"
            >
              {t('beta.refreshStatus')}
            </button>
          </div>
        )}

        {(beta === 'none' || beta === 'rejected') && (
          <form
            onSubmit={submit}
            className="bg-slate-800 rounded-2xl p-6 border border-slate-700 shadow-xl space-y-4"
          >
            <h2 className="text-lg font-bold">
              {beta === 'rejected' ? t('beta.reapplyTitle') : t('beta.applyTitle')}
            </h2>

            {beta === 'rejected' && application?.review_note && (
              <div className="bg-red-950/40 border border-red-500/30 rounded-lg p-3 text-xs text-red-200">
                {t('beta.rejectedNote', { note: application.review_note })}
              </div>
            )}

            <p className="text-xs text-slate-400 leading-relaxed">
              {t('beta.why')}
            </p>

            <div>
              <label className="block text-sm text-slate-300 mb-1">{t('beta.model')}</label>
              <input
                required
                value={vehicleModel}
                onChange={(e) => setVehicleModel(e.target.value)}
                className={inputClass}
                placeholder={t('beta.modelPlaceholder')}
              />
            </div>

            <div>
              <label className="block text-sm text-slate-300 mb-1">{t('beta.moduleLabel')}</label>
              <input
                required
                value={ovmsModule}
                onChange={(e) => setOvmsModule(e.target.value)}
                className={inputClass}
                placeholder={t('beta.modulePlaceholder')}
              />
              <p className="text-[0.6875rem] text-slate-500 mt-1">
                {t('beta.moduleHint')}
              </p>
            </div>

            <div>
              <label className="block text-sm text-slate-300 mb-1">{t('beta.contact')}</label>
              <input
                required
                value={contact}
                onChange={(e) => setContact(e.target.value)}
                className={inputClass}
                placeholder={t('beta.contactPlaceholder')}
              />
            </div>

            <div>
              <label className="block text-sm text-slate-300 mb-1">{t('beta.noteLabel')}</label>
              <textarea
                rows={3}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className={inputClass}
                placeholder={t('beta.notePlaceholder')}
              />
            </div>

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

            <button
              type="submit"
              disabled={busy || loading}
              className="w-full bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold py-3 rounded-lg transition-colors shadow-lg"
            >
              {busy ? t('beta.submitting') : beta === 'rejected' ? t('beta.resubmit') : t('beta.submit')}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

export default BetaGate;
