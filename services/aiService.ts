/**
 * AI drive analysis.
 *
 * The provider key is stored encrypted on the server and never sent to the
 * browser, so this is a thin wrapper over `POST /api/ai/analyze`. The previous
 * version called the providers directly from the page, which meant the key had
 * to be readable by anyone who opened devtools.
 */

import { api, ApiError } from './api';
import type { DriveSession } from '../types';

export async function analyzeDriveEfficiency(drive: DriveSession): Promise<string> {
  try {
    const { text } = await api.ai.analyze({
      distance: drive.distance,
      duration: drive.duration,
      consumption: drive.consumption,
      efficiency: drive.efficiency,
      startSoc: drive.startSoc,
      endSoc: drive.endSoc ?? null,
    });
    return text || '没有返回分析内容。';
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.code === 'ai_not_configured') {
        return '尚未配置 AI 服务。请到「设置 → AI 配置」填写 API Key。';
      }
      return err.message;
    }
    return 'AI 分析失败，请稍后再试。';
  }
}
