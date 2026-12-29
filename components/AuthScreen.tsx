/**
 * Sign in / sign up / password reset.
 *
 * Registration is open but grants nothing on its own: the account can sign in,
 * submit a beta application, and that is all until an administrator approves
 * it. That is why this screen does not promise access -- it says what happens
 * next.
 *
 * The language switch lives here as well as in Settings: this is the first
 * screen a signed-out visitor sees, and an international product should not
 * make them sign in before they can read the form.
 */

import React, { useState } from 'react';
import { api, ApiError } from '../services/api';
import { useAuth } from '../services/auth';
import { useI18n } from '../services/i18n';
import BrandLogo from './BrandLogo';
import LanguageSwitch from './LanguageSwitch';

type Mode = 'login' | 'register' | 'reset' | 'reset-confirm';

const inputClass =
  'w-full bg-slate-900 border border-slate-700 rounded-lg p-3 text-white placeholder-slate-600 focus:ring-2 focus:ring-blue-500 outline-none transition-all';

const AuthScreen: React.FC = () => {
  const { refresh, emailAvailable } = useAuth();
  const { t } = useI18n();
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reset = (next: Mode) => {
    setMode(next);
    setError(null);
    setNotice(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (mode === 'login') {
        await api.auth.login(email, password);
        await refresh();
      } else if (mode === 'register') {
        const res = await api.auth.register(email, password);
        setNotice(res.message);
        setMode('login');
      } else if (mode === 'reset') {
        const res = await api.auth.requestReset(email);
        setNotice(res.message);
      } else {
        const res = await api.auth.resetPassword(token, password);
        setNotice(res.message);
        setMode('login');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('auth.failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-900 text-slate-100 flex items-center justify-center p-4 relative">
      <LanguageSwitch className="absolute top-4 right-4" />

      <div className="w-full max-w-md space-y-6">
        <div className="text-center">
          <h1 className="flex justify-center"><BrandLogo size="lg" /></h1>
          <p className="text-sm text-slate-400 mt-1">{t('auth.tagline')}</p>
        </div>

        {!emailAvailable && (
          <div className="bg-amber-950/40 border border-amber-500/30 rounded-xl p-4 text-xs text-amber-200 leading-relaxed">
            <strong className="block mb-1">{t('auth.mailNotReadyTitle')}</strong>
            {t('auth.mailNotReadyBody')}
          </div>
        )}

        <form onSubmit={submit} className="bg-slate-800 rounded-2xl p-6 border border-slate-700 shadow-xl space-y-4">
          {mode !== 'reset-confirm' && (
            <div>
              <label className="block text-sm text-slate-300 mb-1">{t('auth.email')}</label>
              <input
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={inputClass}
                placeholder="you@example.com"
              />
            </div>
          )}

          {mode !== 'reset' && (
            <div>
              <label className="block text-sm text-slate-300 mb-1">
                {mode === 'reset-confirm' ? t('auth.newPassword') : t('auth.password')}
              </label>
              <input
                type="password"
                required
                minLength={10}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={inputClass}
                placeholder={t('auth.passwordPlaceholder')}
              />
            </div>
          )}

          {mode === 'reset-confirm' && (
            <div>
              <label className="block text-sm text-slate-300 mb-1">{t('auth.token')}</label>
              <input
                type="text"
                required
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className={`${inputClass} font-mono text-xs`}
                placeholder={t('auth.tokenPlaceholder')}
              />
            </div>
          )}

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
            disabled={busy}
            className="w-full bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold py-3 rounded-lg transition-colors shadow-lg"
          >
            {busy
              ? t('common.busy')
              : mode === 'login'
                ? t('auth.submit.login')
                : mode === 'register'
                  ? t('auth.submit.register')
                  : mode === 'reset'
                    ? t('auth.submit.reset')
                    : t('auth.submit.resetConfirm')}
          </button>
        </form>

        <div className="text-center text-sm text-slate-400 space-y-2">
          {mode === 'login' && (
            <>
              <div>
                {t('auth.noAccount')}{' '}
                <button onClick={() => reset('register')} className="text-blue-400 hover:text-blue-300">
                  {t('auth.submit.register')}
                </button>
              </div>
              <div>
                <button onClick={() => reset('reset')} className="text-slate-500 hover:text-slate-300">
                  {t('auth.forgot')}
                </button>
              </div>
            </>
          )}
          {mode === 'register' && (
            <div>
              {t('auth.haveAccount')}{' '}
              <button onClick={() => reset('login')} className="text-blue-400 hover:text-blue-300">
                {t('auth.submit.login')}
              </button>
            </div>
          )}
          {mode === 'reset' && (
            <div className="space-y-1">
              <div>
                {t('auth.haveToken')}{' '}
                <button
                  onClick={() => reset('reset-confirm')}
                  className="text-blue-400 hover:text-blue-300"
                >
                  {t('auth.resetNow')}
                </button>
              </div>
              <div>
                <button onClick={() => reset('login')} className="text-slate-500 hover:text-slate-300">
                  {t('auth.backToLogin')}
                </button>
              </div>
            </div>
          )}
          {mode === 'reset-confirm' && (
            <div>
              <button onClick={() => reset('login')} className="text-slate-500 hover:text-slate-300">
                {t('auth.backToLogin')}
              </button>
            </div>
          )}
        </div>

        <p className="text-center text-xs text-slate-600">
          {t('auth.betaNote')}
        </p>
      </div>
    </div>
  );
};

export default AuthScreen;
