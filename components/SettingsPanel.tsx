/**
 * Settings: charging tariffs, AI provider, account.
 *
 * Charging locations live in the database (they used to sit in localStorage
 * and were therefore lost when the browser data was cleared). The fallback
 * rate and currency stay local: they are a display preference with no security
 * weight, and the server has no place to put them.
 */

import React, { useEffect, useState } from 'react';
import { api, ApiError, type AiConfig, type ChargingLocation } from '../services/api';
import { useAuth } from '../services/auth';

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

  const [newName, setNewName] = useState('');
  const [newFlat, setNewFlat] = useState(true);
  const [newRate, setNewRate] = useState('0.6');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [ai, setAi] = useState<AiConfig | null>(null);
  const [provider, setProvider] = useState<'gemini' | 'openai'>('gemini');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);

  useEffect(() => {
    api.ai
      .config()
      .then((res) => {
        setAi(res.config);
        if (res.config) {
          setProvider(res.config.provider);
          setBaseUrl(res.config.baseUrl ?? '');
          setModel(res.config.model ?? '');
        }
      })
      .catch(() => undefined);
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
      setNotice('已添加充电地点');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '添加失败');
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
      setError(err instanceof ApiError ? err.message : '删除失败');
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
      setError(err instanceof ApiError ? err.message : '添加时段失败');
    } finally {
      setBusy(false);
    }
  };

  const saveAi = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.ai.saveConfig({
        provider,
        baseUrl: provider === 'openai' ? baseUrl || null : null,
        model: model || null,
        apiKey: apiKey || undefined,
      });
      setApiKey('');
      const res = await api.ai.config();
      setAi(res.config);
      setNotice('AI 配置已保存');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const clearAi = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.ai.clearConfig();
      setAi(null);
      setApiKey('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '清除失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6 pb-10">
      <h2 className="text-2xl font-bold">设置</h2>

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

      {/* 账号 */}
      <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-3">
        <h3 className="font-bold text-white">账号</h3>
        <div className="text-sm text-slate-300">{user?.email}</div>
        <div className="text-xs text-slate-500">
          {user?.emailVerifiedAt ? '邮箱已验证' : '邮箱未验证（数据功能不可用）'}
        </div>
        <button
          onClick={() => void signOut()}
          className="text-xs bg-slate-700 hover:bg-slate-600 text-white px-3 py-2 rounded-lg font-bold"
        >
          退出登录
        </button>
      </div>

      {/* 电价 */}
      <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-4">
        <h3 className="font-bold text-white">充电电价</h3>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">货币</label>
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
            <label className="block text-xs text-slate-400 mb-1">默认电价（无匹配地点时）</label>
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
                  删除
                </button>
              </div>
              {loc.is_flat_rate ? (
                <div className="text-sm text-slate-300">
                  固定电价 {loc.flat_rate ?? '—'} {loc.currency}/kWh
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
              还没有充电地点。没有匹配地点的充电记录会按默认电价计算。
            </p>
          )}
        </div>

        <form onSubmit={addLocation} className="space-y-3 pt-3 border-t border-slate-700">
          <div className="text-xs text-slate-400 font-bold">新增地点</div>
          <input
            required
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className={inputClass}
            placeholder="地点名称，需与充电记录里的位置名一致"
          />
          <div className="flex items-center gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                checked={newFlat}
                onChange={() => setNewFlat(true)}
                className="accent-green-500"
              />
              固定电价
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                checked={!newFlat}
                onChange={() => setNewFlat(false)}
                className="accent-blue-500"
              />
              分时电价
            </label>
          </div>
          {newFlat && (
            <input
              type="number"
              step="0.001"
              value={newRate}
              onChange={(e) => setNewRate(e.target.value)}
              className={inputClass}
              placeholder="每 kWh 电价"
            />
          )}
          <button
            type="submit"
            disabled={busy || !newName}
            className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold px-4 py-2.5 rounded-lg text-sm"
          >
            添加
          </button>
        </form>
      </div>

      {/* AI */}
      <form onSubmit={saveAi} className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-4">
        <h3 className="font-bold text-white">AI 配置</h3>
        <p className="text-xs text-slate-500 leading-relaxed">
          API Key 加密保存在服务端，不会回传到浏览器。用于「行程 → AI Insight」。
        </p>

        <div className="flex bg-slate-900 rounded-lg p-1 border border-slate-700">
          <button
            type="button"
            onClick={() => setProvider('gemini')}
            className={`flex-1 py-2 rounded-md text-sm font-bold ${
              provider === 'gemini' ? 'bg-indigo-600 text-white' : 'text-slate-400'
            }`}
          >
            Google Gemini
          </button>
          <button
            type="button"
            onClick={() => setProvider('openai')}
            className={`flex-1 py-2 rounded-md text-sm font-bold ${
              provider === 'openai' ? 'bg-indigo-600 text-white' : 'text-slate-400'
            }`}
          >
            OpenAI 兼容
          </button>
        </div>

        {provider === 'openai' && (
          <>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Base URL（必须 https）</label>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                className={`${inputClass} font-mono text-sm`}
                placeholder="https://api.siliconflow.cn/v1"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">模型</label>
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className={`${inputClass} font-mono text-sm`}
                placeholder="deepseek-ai/DeepSeek-V3"
              />
            </div>
          </>
        )}

        {provider === 'gemini' && (
          <div>
            <label className="block text-xs text-slate-400 mb-1">模型（可选）</label>
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className={`${inputClass} font-mono text-sm`}
              placeholder="gemini-2.5-flash"
            />
          </div>
        )}

        <div>
          <label className="block text-xs text-slate-400 mb-1">
            API Key {ai?.hasApiKey ? '（已保存，留空则不修改）' : ''}
          </label>
          <input
            type={showKey ? 'text' : 'password'}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            className={`${inputClass} font-mono text-sm`}
            placeholder={ai?.hasApiKey ? '••••••••' : '粘贴 API Key'}
          />
          <label className="flex items-center gap-2 text-xs text-slate-500 mt-2">
            <input type="checkbox" checked={showKey} onChange={(e) => setShowKey(e.target.checked)} />
            显示密钥
          </label>
        </div>

        <div className="flex gap-2">
          <button
            type="submit"
            disabled={busy}
            className="flex-1 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-bold py-2.5 rounded-lg text-sm"
          >
            保存
          </button>
          {ai && (
            <button
              type="button"
              onClick={() => void clearAi()}
              disabled={busy}
              className="bg-slate-700 hover:bg-slate-600 text-white font-bold px-4 py-2.5 rounded-lg text-sm"
            >
              清除
            </button>
          )}
        </div>
      </form>

      <div className="text-center text-xs text-slate-600">OVMS Mate · 内测版</div>
    </div>
  );
};

const SegmentAdder: React.FC<{
  onAdd: (startHour: number, endHour: number, rate: number) => void;
  disabled: boolean;
}> = ({ onAdd, disabled }) => {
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
        + 时段
      </button>
    </div>
  );
};

export default SettingsPanel;
