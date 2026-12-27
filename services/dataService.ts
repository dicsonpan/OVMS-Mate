/**
 * Data access for the UI.
 *
 * Everything goes through the OVMS Mate API now -- there is no Supabase client
 * and no mock fallback. When a call fails the caller gets an exception rather
 * than fabricated data: a dashboard that silently shows invented numbers is
 * worse than one that shows an error.
 */

import { api, ApiError } from './api';
import {
  toChargeChart,
  toChargeSession,
  toDrivePath,
  toDriveSession,
  toTelemetry,
} from './adapters';
import type { ChargeSession, DrivePathPoint, DriveSession, TelemetryData } from '../types';

export { ApiError };

export interface FetchLatestResult {
  telemetry: TelemetryData | null;
  rawMetrics: Record<string, string>;
}

export async function fetchLatestTelemetry(vehicleId: string): Promise<FetchLatestResult> {
  const res = await api.telemetry.latest(vehicleId);
  return {
    telemetry: toTelemetry(res.latest, res.metrics ?? {}, res.freshness, res.status),
    rawMetrics: res.metrics ?? {},
  };
}

export interface FetchDrivesOptions {
  vehicleId: string;
  limit?: number;
  offset?: number;
  startDate?: string;
  endDate?: string;
  /** How many of the returned drives to load trajectories for. */
  withPaths?: number;
}

export async function fetchDrives(options: FetchDrivesOptions): Promise<DriveSession[]> {
  const { vehicleId, limit = 50, offset = 0, startDate, endDate, withPaths = 0 } = options;
  const res = await api.drives.list(vehicleId, {
    limit,
    offset,
    from: startDate,
    to: endDate,
  });

  const drives = res.drives.map((row) => toDriveSession(row));
  if (withPaths <= 0) return drives;

  // Trajectories are a separate request per drive, so load them in small
  // batches rather than firing fifty at once.
  const targets = drives.slice(0, withPaths);
  const BATCH = 5;
  for (let i = 0; i < targets.length; i += BATCH) {
    const slice = targets.slice(i, i + BATCH);
    await Promise.all(
      slice.map(async (drive) => {
        try {
          const pts = await api.drives.points(vehicleId, drive.id, 150);
          drive.path = toDrivePath(pts.points);
        } catch {
          // A drive without points still renders; only its speed chart is empty.
        }
      }),
    );
  }
  return drives;
}

export async function fetchDrivePath(
  vehicleId: string,
  driveId: string,
  max = 2000,
): Promise<DrivePathPoint[]> {
  const pts = await api.drives.points(vehicleId, driveId, max);
  return toDrivePath(pts.points);
}

export interface FetchChargesOptions {
  vehicleId: string;
  limit?: number;
  offset?: number;
  startDate?: string;
  endDate?: string;
  /** How many of the returned sessions to load power curves for. */
  withCharts?: number;
}

export async function fetchCharges(options: FetchChargesOptions): Promise<ChargeSession[]> {
  const { vehicleId, limit = 50, offset = 0, startDate, endDate, withCharts = 0 } = options;
  const res = await api.charges.list(vehicleId, {
    limit,
    offset,
    from: startDate,
    to: endDate,
  });

  const charges = res.charges.map((row) => toChargeSession(row));
  if (withCharts <= 0) return charges;

  const targets = charges.slice(0, withCharts);
  const BATCH = 5;
  for (let i = 0; i < targets.length; i += BATCH) {
    const slice = targets.slice(i, i + BATCH);
    await Promise.all(
      slice.map(async (charge) => {
        try {
          const pts = await api.charges.points(vehicleId, charge.id);
          charge.chartData = toChargeChart(pts.points);
        } catch {
          // Cost falls back to the rate at session start without a curve.
        }
      }),
    );
  }
  return charges;
}
