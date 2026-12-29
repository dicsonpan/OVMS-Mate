/**
 * Data freshness banner.
 *
 * The BMW i3 stops answering on the OBD-II port once it is locked, so the
 * module keeps publishing but the numbers stop changing. This says so out loud
 * instead of letting a stale SoC look live.
 *
 * `freshness.reason` is produced by the Worker and is still Chinese-only; the
 * banner localises its own wording around it. Server-side messages are a
 * separate pass (they need an error code rather than a string to translate).
 */

import React from 'react';
import { translate, useI18n, type Locale } from '../services/i18n';

interface FreshnessBannerProps {
  freshness?: { live: boolean; reason: string; ageSeconds: number | null };
  streamState: 'connecting' | 'open' | 'closed';
}

export function formatAge(seconds: number, locale: Locale): string {
  if (seconds < 90) return translate(locale, 'freshness.ageSeconds', { n: Math.round(seconds) });
  if (seconds < 3600 * 2) {
    return translate(locale, 'freshness.ageMinutes', { n: Math.round(seconds / 60) });
  }
  if (seconds < 86400 * 2) {
    return translate(locale, 'freshness.ageHours', { n: (seconds / 3600).toFixed(1) });
  }
  return translate(locale, 'freshness.ageDays', { n: (seconds / 86400).toFixed(1) });
}

const FreshnessBanner: React.FC<FreshnessBannerProps> = ({ freshness, streamState }) => {
  const { t, locale } = useI18n();

  // A socket that has not opened yet is not a failure, and saying "disconnected"
  // while the first connection is still in flight is the first thing a user on
  // a slow link would see.
  if (streamState === 'connecting') {
    return (
      <div className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-400 flex items-center gap-2">
        <span className="h-2 w-2 rounded-full bg-slate-500 animate-pulse" />
        {t('freshness.connecting')}
      </div>
    );
  }

  if (streamState === 'closed') {
    return (
      <div className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-400 flex items-center gap-2">
        <span className="h-2 w-2 rounded-full bg-slate-500" />
        {t('freshness.closed')}
      </div>
    );
  }

  if (!freshness) return null;

  if (freshness.live) {
    return (
      <div className="bg-emerald-950/30 border border-emerald-500/20 rounded-xl px-3 py-2 text-xs text-emerald-300 flex items-center gap-2">
        <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
        {t('freshness.live')} · {freshness.reason}
        {freshness.ageSeconds !== null && freshness.ageSeconds > 0 && (
          <span className="text-emerald-300/70">
            · {t('freshness.ago', { age: formatAge(freshness.ageSeconds, locale) })}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="bg-amber-950/40 border border-amber-500/30 rounded-xl px-3 py-2 text-xs text-amber-200 space-y-0.5">
      <div className="flex items-center gap-2">
        <span className="h-2 w-2 rounded-full bg-amber-400" />
        <strong>{t('freshness.staleTitle')}</strong>
      </div>
      <div className="text-amber-200/70 pl-4">
        {t('freshness.staleBody', { reason: freshness.reason })}
      </div>
    </div>
  );
};

export default FreshnessBanner;
