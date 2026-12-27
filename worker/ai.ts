/**
 * AI drive analysis.
 *
 * The provider key lives encrypted in `ai_configs` and is never sent back to
 * the browser, so the request has to be proxied here rather than made from the
 * page. That is the whole point of storing it server-side: a key that reaches
 * the client can be read out of devtools.
 *
 * The caller sends the drive's numbers rather than a drive id. That keeps the
 * endpoint from having to re-derive ownership of a row and means the prompt is
 * built from exactly what the user is looking at.
 */

import { decryptSecret, fail, hasCsrfHeader, json, rateLimit, readJson } from './lib';
import { requireVerifiedSession } from './auth';
import type { Env } from './types';

/** How much of an upstream error we are willing to repeat back. */
const MAX_ERROR_CHARS = 160;

interface DriveStats {
  distance: number;
  duration: number;
  consumption: number;
  efficiency: number;
  startSoc: number;
  endSoc: number | null;
}

function buildPrompt(d: DriveStats): string {
  const avgSpeed = d.duration > 0 ? d.distance / (d.duration / 60) : 0;
  return [
    'Analyze this EV drive session for efficiency improvements.',
    '',
    'Data:',
    `- Distance: ${d.distance.toFixed(1)} km`,
    `- Duration: ${Math.round(d.duration)} min`,
    `- Consumption: ${d.consumption.toFixed(2)} kWh`,
    `- Efficiency: ${Math.round(d.efficiency)} Wh/km`,
    `- Start SoC: ${d.startSoc}%`,
    `- End SoC: ${d.endSoc ?? d.startSoc}%`,
    `- Avg Speed: ${avgSpeed.toFixed(1)} km/h`,
    '',
    'The car is a BMW i3.',
    'Provide 3 brief, bulleted tips on how to improve efficiency based on these numbers.',
    'Keep the tone helpful and technical. Answer in Chinese.',
  ].join('\n');
}

/** Clamps a client-supplied number into a sane range. */
function num(v: unknown, min: number, max: number): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

export async function handleAiAnalyze(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const { user } = auth;

  // Each call spends the user's own API quota, but a runaway client should not
  // be able to empty it in a minute.
  const rl = await rateLimit(env.KV, `ai:${user.id}`, 20, 3600);
  if (!rl.ok) return fail('AI 分析请求过于频繁，请一小时后再试', 429);

  const body = await readJson<{ drive?: Record<string, unknown> }>(request, 8 * 1024);
  if (!body?.drive) return fail('invalid request body', 400);

  const drive: DriveStats = {
    distance: num(body.drive.distance, 0, 5000) ?? 0,
    duration: num(body.drive.duration, 0, 60 * 48) ?? 0,
    consumption: num(body.drive.consumption, 0, 1000) ?? 0,
    efficiency: num(body.drive.efficiency, 0, 5000) ?? 0,
    startSoc: num(body.drive.startSoc, 0, 100) ?? 0,
    endSoc: num(body.drive.endSoc, 0, 100),
  };
  if (drive.distance <= 0) return fail('行程数据不完整，无法分析', 400);

  const cfg = await env.DB.prepare(
    `SELECT provider, base_url, model, api_key_enc FROM ai_configs WHERE user_id = ?1`,
  )
    .bind(user.id)
    .first<{
      provider: 'gemini' | 'openai';
      base_url: string | null;
      model: string | null;
      api_key_enc: string | null;
    }>();

  if (!cfg || !cfg.api_key_enc) return fail('请先在设置中配置 AI 服务', 400, { code: 'ai_not_configured' });

  let apiKey: string;
  try {
    apiKey = await decryptSecret(cfg.api_key_enc, env.DATA_KEY, `ai:${user.id}`);
  } catch {
    // Wrong DATA_KEY or a tampered row. Never echo the detail.
    return fail('AI 配置无法读取，请重新填写 API Key', 500);
  }

  const prompt = buildPrompt(drive);

  try {
    const text =
      cfg.provider === 'openai'
        ? await callOpenAiCompatible(cfg.base_url, cfg.model, apiKey, prompt)
        : await callGemini(cfg.model, apiKey, prompt);
    return json({ text });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Provider errors can be verbose and sometimes quote the key back; keep
    // only a bounded, key-free excerpt.
    console.error('ai analyze failed', { userId: user.id, provider: cfg.provider, message });
    return fail(`AI 分析失败：${message.slice(0, MAX_ERROR_CHARS)}`, 502);
  }
}

async function callGemini(model: string | null, apiKey: string, prompt: string): Promise<string> {
  const name = model && /^[A-Za-z0-9._-]{1,80}$/.test(model) ? model : 'gemini-2.5-flash';
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(name)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') || '';
}

async function callOpenAiCompatible(
  baseUrl: string | null,
  model: string | null,
  apiKey: string,
  prompt: string,
): Promise<string> {
  const base = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  // The base URL comes from the user, so it is validated at write time to be
  // https; re-check here because this is the code that actually dials out.
  if (!/^https:\/\//.test(base)) throw new Error('base URL 必须使用 https');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: model || 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'You are an automotive efficiency expert.' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.7,
      max_tokens: 500,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`上游 HTTP ${res.status}`);
  const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return data.choices?.[0]?.message?.content || '';
}
