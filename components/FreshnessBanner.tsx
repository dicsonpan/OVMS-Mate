/**
 * Data freshness banner.
 *
 * The BMW i3 stops answering on the OBD-II port once it is locked, so the
 * module keeps publishing but the numbers stop changing. This says so out loud
 * instead of letting a stale SoC look live.
 */

import React from 'react';

interface FreshnessBannerProps {
  freshness?: { live: boolean; reason: string; ageSeconds: number | null };
  streamState: 'connecting' | 'open' | 'closed';
}

export function formatAge(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} 秒`;
  if (seconds < 3600 * 2) return `${Math.round(seconds / 60)} 分钟`;
  if (seconds < 86400 * 2) return `${(seconds / 3600).toFixed(1)} 小时`;
  return `${(seconds / 86400).toFixed(1)} 天`;
}

const FreshnessBanner: React.FC<FreshnessBannerProps> = ({ freshness, streamState }) => {
  // A socket that has not opened yet is not a failure, and saying "disconnected"
  // while the first connection is still in flight is the first thing a user on
  // a slow link would see.
  if (streamState === 'connecting') {
    return (
      <div className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-400 flex items-center gap-2">
        <span className="h-2 w-2 rounded-full bg-slate-500 animate-pulse" />
        正在连接实时数据…
      </div>
    );
  }

  if (streamState === 'closed') {
    return (
      <div className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-400 flex items-center gap-2">
        <span className="h-2 w-2 rounded-full bg-slate-500" />
        实时连接已断开，正在重连…（每 30 秒会拉取一次）
      </div>
    );
  }

  if (!freshness) return null;

  if (freshness.live) {
    return (
      <div className="bg-emerald-950/30 border border-emerald-500/20 rounded-xl px-3 py-2 text-xs text-emerald-300 flex items-center gap-2">
        <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
        实时 · {freshness.reason}
        {freshness.ageSeconds !== null && freshness.ageSeconds > 0 && (
          <span className="text-emerald-300/70">· {formatAge(freshness.ageSeconds)}前</span>
        )}
      </div>
    );
  }

  return (
    <div className="bg-amber-950/40 border border-amber-500/30 rounded-xl px-3 py-2 text-xs text-amber-200 space-y-0.5">
      <div className="flex items-center gap-2">
        <span className="h-2 w-2 rounded-full bg-amber-400" />
        <strong>数据已过期</strong>
      </div>
      <div className="text-amber-200/70 pl-4">
        {freshness.reason}。下面显示的是最后一次读到的值，不是当前值。
      </div>
    </div>
  );
};

export default FreshnessBanner;
