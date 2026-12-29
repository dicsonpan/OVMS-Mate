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
import BrandLogo from './BrandLogo';

const inputClass =
  'w-full bg-slate-900 border border-slate-700 rounded-lg p-3 text-white placeholder-slate-600 focus:ring-2 focus:ring-blue-500 outline-none transition-all';

const BetaGate: React.FC = () => {
  const { user, beta, emailAvailable, refresh, signOut } = useAuth();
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
      setError(err instanceof ApiError ? err.message : '无法读取申请状态');
    } finally {
      setLoading(false);
    }
  }, []);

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
      setNotice('申请已提交，管理员审核后会通知你。');
      await load();
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '提交失败，请稍后再试');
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
              <span className="text-sm text-slate-400 font-medium">内测</span>
            </h1>
            <p className="text-sm text-slate-400 mt-1">{user?.email}</p>
          </div>
          <button
            onClick={() => void signOut()}
            className="text-xs text-slate-500 hover:text-slate-300 shrink-0"
          >
            退出登录
          </button>
        </div>

        {unverified && (
          <div className="bg-amber-950/40 border border-amber-500/30 rounded-xl p-4 text-sm text-amber-200 space-y-2">
            <strong className="block">邮箱尚未验证</strong>
            <p className="text-xs leading-relaxed">
              {emailAvailable
                ? '请先点击验证邮件里的链接。验证之后才能查看数据。'
                : '邮件服务尚未就绪，你不会收到验证邮件。请把账号邮箱发给管理员，由管理员生成验证链接给你。'}
            </p>
          </div>
        )}

        {beta === 'pending' && (
          <div className="bg-slate-800 rounded-2xl p-6 border border-slate-700 space-y-3">
            <div className="flex items-center gap-2">
              <span className="h-2.5 w-2.5 rounded-full bg-amber-400 animate-pulse" />
              <h2 className="font-bold">申请审核中</h2>
            </div>
            <p className="text-sm text-slate-400 leading-relaxed">
              管理员审核通过后，你就可以添加车辆并拿到 OVMS 模块的连接凭据。
            </p>
            {application && (
              <dl className="text-xs text-slate-400 space-y-1 pt-2 border-t border-slate-700">
                <div>车型：{application.vehicle_model}</div>
                <div>模块：{application.ovms_module}</div>
                <div>联系方式：{application.contact}</div>
                {application.note && <div>备注：{application.note}</div>}
              </dl>
            )}
            <button
              onClick={() => void load()}
              className="text-xs text-blue-400 hover:text-blue-300"
            >
              刷新状态
            </button>
          </div>
        )}

        {(beta === 'none' || beta === 'rejected') && (
          <form
            onSubmit={submit}
            className="bg-slate-800 rounded-2xl p-6 border border-slate-700 shadow-xl space-y-4"
          >
            <h2 className="text-lg font-bold">
              {beta === 'rejected' ? '重新申请内测' : '申请加入内测'}
            </h2>

            {beta === 'rejected' && application?.review_note && (
              <div className="bg-red-950/40 border border-red-500/30 rounded-lg p-3 text-xs text-red-200">
                上次未通过：{application.review_note}
              </div>
            )}

            <p className="text-xs text-slate-400 leading-relaxed">
              内测期间需要人工确认车型与模块，因为发放的 MQTT 凭据会连到我们自建的服务器。
            </p>

            <div>
              <label className="block text-sm text-slate-300 mb-1">车型</label>
              <input
                required
                value={vehicleModel}
                onChange={(e) => setVehicleModel(e.target.value)}
                className={inputClass}
                placeholder="例如 BMW i3 2017"
              />
            </div>

            <div>
              <label className="block text-sm text-slate-300 mb-1">OVMS 模块与固件版本</label>
              <input
                required
                value={ovmsModule}
                onChange={(e) => setOvmsModule(e.target.value)}
                className={inputClass}
                placeholder="例如 OVMS v3 / 3.3.006"
              />
              <p className="text-[0.6875rem] text-slate-500 mt-1">
                可以在模块控制台的 Status 页面看到版本号。
              </p>
            </div>

            <div>
              <label className="block text-sm text-slate-300 mb-1">联系方式</label>
              <input
                required
                value={contact}
                onChange={(e) => setContact(e.target.value)}
                className={inputClass}
                placeholder="微信号 / 手机号 / 邮箱"
              />
            </div>

            <div>
              <label className="block text-sm text-slate-300 mb-1">补充说明（可选）</label>
              <textarea
                rows={3}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className={inputClass}
                placeholder="例如常停在地下车库、想用行程统计"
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
              {busy ? '提交中…' : beta === 'rejected' ? '重新提交' : '提交申请'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

export default BetaGate;
