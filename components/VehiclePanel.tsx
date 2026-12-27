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
  const [copied, setCopied] = useState(false);
  const { mqtt, ovmsConfig } = revealed;

  return (
    <div className="bg-slate-800 rounded-2xl p-5 border border-blue-500/40 space-y-4">
      <div className="flex justify-between items-start gap-3">
        <h3 className="font-bold text-white">{revealed.heading}</h3>
        <button onClick={onDismiss} className="text-xs text-slate-500 hover:text-slate-300">
          关闭
        </button>
      </div>

      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-xs text-slate-500">服务器</dt>
          <dd className="font-mono text-white break-all">{mqtt.server}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">端口 / TLS</dt>
          <dd className="font-mono text-white">
            {mqtt.port} / {mqtt.tls ? 'TLS' : '明文'}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">用户名</dt>
          <dd className="font-mono text-white break-all">{mqtt.username}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">密码</dt>
          <dd className="font-mono text-amber-300 break-all">{mqtt.password}</dd>
        </div>
      </dl>

      {!mqtt.tls && (
        <div className="bg-amber-950/40 border border-amber-500/30 rounded-lg p-3 text-xs text-amber-200 leading-relaxed">
          <strong className="block mb-1">内测期间使用明文连接</strong>
          MQTT 密码在公网上是明文传输的。请不要复用你的其他密码，内测结束后我们会通知你轮换凭据。
        </div>
      )}

      <div>
        <div className="flex justify-between items-center mb-1">
          <span className="text-xs text-slate-400">在 OVMS 模块控制台逐行执行：</span>
          <button
            onClick={() => {
              void navigator.clipboard?.writeText(ovmsConfig.command);
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }}
            className="text-xs text-blue-400 hover:text-blue-300"
          >
            {copied ? '已复制' : '复制全部'}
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
      setRevealed({ mqtt: res.mqtt, ovmsConfig: res.ovmsConfig, heading: `已创建「${res.vehicle.name}」` });
      setName('');
      await onChanged();
      onSelect(res.vehicle.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '创建失败');
    } finally {
      setBusy(false);
    }
  };

  const rotate = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.vehicles.rotateCredentials(id);
      setRevealed({ mqtt: res.mqtt, ovmsConfig: res.ovmsConfig, heading: '凭据已轮换，旧凭据已作废' });
      await onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '轮换失败');
    } finally {
      setBusy(false);
    }
  };

  const reveal = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.vehicles.revealCredentials(id, confirmPassword);
      setRevealed({ mqtt: res.mqtt, ovmsConfig: res.ovmsConfig, heading: '当前凭据' });
      setRevealFor(null);
      setConfirmPassword('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '验证失败');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm('删除车辆会同时作废它的 MQTT 凭据，并停止接收数据。确定吗？')) return;
    setBusy(true);
    setError(null);
    try {
      await api.vehicles.remove(id);
      await onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '删除失败');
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
        <h3 className="font-bold text-white">我的车辆</h3>
        {vehicles.length === 0 && (
          <p className="text-sm text-slate-500">还没有车辆。添加一台后会生成模块连接凭据。</p>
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
                {v.tenant_id ? `租户 ${v.tenant_id}` : '未分配凭据'}
                {v.provisioned_at ? ' · 已开通' : v.tenant_id ? ' · 开通中' : ''}
                {v.last_seen_at ? ` · 最近上报 ${new Date(v.last_seen_at).toLocaleString()}` : ''}
              </div>
            </button>
            <button
              onClick={() => void remove(v.id)}
              disabled={busy}
              className="text-xs text-red-400 hover:text-red-300 disabled:opacity-50 shrink-0"
            >
              删除
            </button>
          </div>
        ))}
      </div>

      {selected && (
        <div className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-3">
          <h3 className="font-bold text-white">「{selected.name}」的凭据</h3>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => setRevealFor(revealFor === selected.id ? null : selected.id)}
              disabled={busy}
              className="text-xs bg-slate-700 hover:bg-slate-600 text-white px-3 py-2 rounded-lg font-bold"
            >
              查看凭据
            </button>
            <button
              onClick={() => void rotate(selected.id)}
              disabled={busy}
              className="text-xs bg-amber-600 hover:bg-amber-500 text-white px-3 py-2 rounded-lg font-bold"
            >
              轮换凭据
            </button>
          </div>

          {revealFor === selected.id && (
            <div className="space-y-2 pt-2 border-t border-slate-700">
              <label className="block text-xs text-slate-400">输入账号密码以确认身份</label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className={inputClass}
                placeholder="账号密码"
              />
              <button
                onClick={() => void reveal(selected.id)}
                disabled={busy || !confirmPassword}
                className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-bold px-4 py-2 rounded-lg"
              >
                确认查看
              </button>
            </div>
          )}
        </div>
      )}

      <form onSubmit={create} className="bg-slate-800 rounded-2xl p-5 border border-slate-700 space-y-3">
        <h3 className="font-bold text-white">添加车辆</h3>
        <div>
          <label className="block text-sm text-slate-300 mb-1">车辆名称</label>
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputClass}
            placeholder="例如 我的 i3"
          />
        </div>
        <button
          type="submit"
          disabled={busy || !name}
          className="w-full bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold py-3 rounded-lg transition-colors shadow-lg"
        >
          {busy ? '处理中…' : '创建并生成凭据'}
        </button>
      </form>
    </div>
  );
};

export default VehiclePanel;
