/**
 * Administrator panel: the closed-beta review queue.
 *
 * The one thing worth noticing is what happens when an application is
 * approved and the applicant has not verified their address: the response
 * carries a one-time verification link. With the mail transport unavailable
 * that link is the only way in, so the panel makes it obvious and easy to copy
 * rather than burying it in a toast.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type AdminUser, type BetaApplication } from '../services/api';
import { formatDateTime, useI18n } from '../services/i18n';

const CopyableLink: React.FC<{ link: string; label: string }> = ({ link, label }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="bg-slate-900/70 border border-slate-700 rounded-lg p-3 space-y-2">
      <div className="text-xs text-slate-400">{label}</div>
      <div className="font-mono text-[0.6875rem] text-slate-200 break-all">{link}</div>
      <button
        onClick={() => {
          void navigator.clipboard?.writeText(link);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        }}
        className="text-xs bg-blue-600 hover:bg-blue-500 text-white px-3 py-1.5 rounded font-bold"
      >
        {copied ? t('common.copied') : t('admin.copyLink')}
      </button>
    </div>
  );
};

const AdminPanel: React.FC = () => {
  const { t, locale } = useI18n();
  const [tab, setTab] = useState<'queue' | 'users'>('queue');
  const [applications, setApplications] = useState<BetaApplication[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [links, setLinks] = useState<Record<string, { link: string; email: string }>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (tab === 'queue') {
        const res = await api.admin.listApplications('pending');
        setApplications(res.applications);
      } else {
        const res = await api.admin.users();
        setUsers(res.users);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('admin.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [tab, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = async (id: string, decision: 'approved' | 'rejected') => {
    setBusyId(id);
    setError(null);
    try {
      const res = await api.admin.decide(id, decision, notes[id] || undefined);
      if (res.verifyLink) {
        setLinks((prev) => ({ ...prev, [id]: { link: res.verifyLink!, email: res.applicantEmail } }));
      }
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('admin.actionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const issueLink = async (userId: string) => {
    setBusyId(userId);
    setError(null);
    try {
      const res = await api.admin.verifyLink(userId);
      setLinks((prev) => ({ ...prev, [userId]: { link: res.verifyLink, email: res.email } }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('admin.generateFailed'));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="p-4 max-w-2xl mx-auto space-y-4 pb-10">
      <div className="flex items-center justify-between">
        <h2 className="text-2xl font-bold">{t('admin.title')}</h2>
        <button onClick={() => void load()} className="text-xs text-slate-400 hover:text-white">
          {t('common.refresh')}
        </button>
      </div>

      <div className="flex gap-2">
        <button
          onClick={() => setTab('queue')}
          className={`px-3 py-1.5 rounded-lg text-xs font-bold ${
            tab === 'queue' ? 'bg-blue-600 text-white' : 'bg-slate-800 text-slate-400'
          }`}
        >
          {t('admin.queue')}
        </button>
        <button
          onClick={() => setTab('users')}
          className={`px-3 py-1.5 rounded-lg text-xs font-bold ${
            tab === 'users' ? 'bg-blue-600 text-white' : 'bg-slate-800 text-slate-400'
          }`}
        >
          {t('admin.users')}
        </button>
      </div>

      {error && (
        <div className="bg-red-950/50 border border-red-500/40 text-red-200 text-sm rounded-lg p-3">
          {error}
        </div>
      )}

      {loading && <div className="text-center text-slate-500 py-8 text-sm">{t('common.loading')}</div>}

      {!loading && tab === 'queue' && applications.length === 0 && (
        <div className="bg-slate-800/50 border border-dashed border-slate-700 rounded-xl p-10 text-center text-slate-500 text-sm">
          {t('admin.emptyQueue')}
        </div>
      )}

      {!loading &&
        tab === 'queue' &&
        applications.map((app) => (
          <div
            key={app.id}
            className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-3"
          >
            <div className="flex justify-between items-start gap-3">
              <div>
                <div className="font-bold text-white">{app.user_email}</div>
                <div className="text-xs text-slate-500">
                  {t('admin.submittedAt', { time: formatDateTime(app.created_at, locale) })}
                </div>
              </div>
              {!app.email_verified_at && (
                <span className="text-[0.625rem] bg-amber-500/20 text-amber-300 px-2 py-0.5 rounded-full font-bold shrink-0">
                  {t('admin.emailUnverified')}
                </span>
              )}
            </div>

            <dl className="text-sm text-slate-300 space-y-1">
              <div>
                <span className="text-slate-500">{t('beta.model')}：</span>
                {app.vehicle_model}
              </div>
              <div>
                <span className="text-slate-500">{t('beta.module')}：</span>
                {app.ovms_module}
              </div>
              <div>
                <span className="text-slate-500">{t('beta.contact')}：</span>
                {app.contact}
              </div>
              {app.note && (
                <div>
                  <span className="text-slate-500">{t('beta.note')}：</span>
                  {app.note}
                </div>
              )}
            </dl>

            <input
              value={notes[app.id] ?? ''}
              onChange={(e) => setNotes((prev) => ({ ...prev, [app.id]: e.target.value }))}
              placeholder={t('admin.notePlaceholder')}
              className="w-full bg-slate-900 border border-slate-700 rounded-lg p-2.5 text-sm text-white placeholder-slate-600 outline-none focus:border-blue-500"
            />

            <div className="flex gap-2">
              <button
                disabled={busyId === app.id}
                onClick={() => void decide(app.id, 'approved')}
                className="flex-1 bg-green-600 hover:bg-green-500 disabled:opacity-50 text-white font-bold py-2.5 rounded-lg text-sm"
              >
                {t('admin.approve')}
              </button>
              <button
                disabled={busyId === app.id}
                onClick={() => void decide(app.id, 'rejected')}
                className="flex-1 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white font-bold py-2.5 rounded-lg text-sm"
              >
                {t('admin.reject')}
              </button>
            </div>

            {links[app.id] && (
              <CopyableLink
                link={links[app.id].link}
                label={t('admin.approvedLink', { email: links[app.id].email })}
              />
            )}
          </div>
        ))}

      {!loading && tab === 'users' && (
        <div className="space-y-2">
          {users.map((u) => (
            <div
              key={u.id}
              className="bg-slate-800 rounded-xl p-4 border border-slate-700 flex items-center gap-3"
            >
              <div className="flex-1 min-w-0">
                <div className="text-sm font-bold text-white truncate">{u.email}</div>
                <div className="text-[0.6875rem] text-slate-500">
                  {u.email_verified_at ? t('admin.verified') : t('admin.notVerified')} ·{' '}
                  {t('admin.vehicleCount', { count: u.vehicles })} ·{' '}
                  {t('admin.betaStatus', { status: u.beta_status ?? t('admin.notApplied') })}
                </div>
              </div>
              {!u.email_verified_at && (
                <button
                  disabled={busyId === u.id}
                  onClick={() => void issueLink(u.id)}
                  className="text-xs bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white px-3 py-2 rounded-lg font-bold shrink-0"
                >
                  {t('admin.issueLink')}
                </button>
              )}
            </div>
          ))}
          {users.map(
            (u) =>
              links[u.id] && (
                <CopyableLink
                  key={`link-${u.id}`}
                  link={links[u.id].link}
                  label={t('admin.verifyLinkFor', { email: links[u.id].email })}
                />
              ),
          )}
        </div>
      )}
    </div>
  );
};

export default AdminPanel;
