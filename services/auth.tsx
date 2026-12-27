/**
 * Session state for the SPA.
 *
 * One provider owns `/api/session` so every screen agrees on who is signed in,
 * whether they are an administrator, and where their beta application stands.
 * `refresh()` exists because those last two change out of band -- an
 * administrator approves an application while the applicant is looking at the
 * pending screen.
 */

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api, type BetaStatus, type SessionUser } from './api';

interface AuthState {
  loading: boolean;
  user: SessionUser | null;
  role: 'admin' | 'user' | null;
  beta: BetaStatus;
  emailAvailable: boolean;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
  setSession: (user: SessionUser) => void;
}

const AuthContext = createContext<AuthState | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [role, setRole] = useState<'admin' | 'user' | null>(null);
  const [beta, setBeta] = useState<BetaStatus>('none');
  const [emailAvailable, setEmailAvailable] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const [session, health] = await Promise.all([
        api.session(),
        // The mail transport is a deployment property, not a per-user one. The
        // UI needs it to explain why no verification mail arrived.
        api.health().catch(() => ({ emailAvailable: false, betaOpen: true })),
      ]);
      setUser(session.user);
      setRole(session.role);
      setBeta(session.beta);
      setEmailAvailable(health.emailAvailable);
    } catch {
      setUser(null);
      setRole(null);
      setBeta('none');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const signOut = useCallback(async () => {
    await api.auth.logout().catch(() => undefined);
    setUser(null);
    setRole(null);
    setBeta('none');
  }, []);

  const setSession = useCallback((next: SessionUser) => {
    setUser(next);
  }, []);

  return (
    <AuthContext.Provider
      value={{ loading, user, role, beta, emailAvailable, refresh, signOut, setSession }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
