// Periods when a phone stopped reporting. Pure functions, no dependency on HA or Google.
//
// A phone that is standing still may legitimately go quiet for hours, so silence alone is not shown.
// A gap is only reported when there is evidence that something went wrong:
// - "battery": the last battery reading before the silence was nearly empty (the phone switched off);
// - "offline": the phone reappeared far from where it went quiet (it moved without reporting: app
//   killed, location turned off, no data connection).

import { distance, type RawPoint } from './track';

export interface BatterySample {
  /** epoch in ms */
  t: number;
  /** level in % */
  level: number;
}

export type GapReason = 'battery' | 'offline';

export interface SignalGap {
  reason: GapReason;
  /** last report before the silence (epoch ms) */
  start: number;
  /** first report after it, or the current time while it lasts */
  end: number;
  /** still silent */
  ongoing: boolean;
  /** last known position before the silence */
  lat: number;
  lng: number;
  /** last battery level before the silence (%) */
  battery?: number;
}

export interface GapOptions {
  /** current time, or the end of a past window */
  now: number;
  /** whether `now` is the real present (a gap can still be going on) */
  live: boolean;
  /** shortest silence worth reporting (ms) */
  minGap?: number;
}

/** at or below this battery level (%), a silence means the phone switched off */
export const LOW_BATTERY = 5;
/** shortest silence reported by default */
export const MIN_GAP = 15 * 60_000;
/** a silence must also be this × the phone's usual reporting interval */
const GAP_FACTOR = 3;
/** a phone in normal mode may report only every 10–20 min on the move: "offline" needs a longer silence */
export const MIN_OFFLINE_GAP = 30 * 60_000;
/** reappearing at least this far away means the phone moved without reporting (m) */
const MOVED_DISTANCE = 500;

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : 0;
}

/**
 * Finds the reportable silences in a phone's reports.
 *
 * @param points every position the phone reported, including inaccurate ones (they still prove it was on)
 * @param battery battery readings of the same phone, if known; any reading also proves it was on
 */
export function findGaps(points: RawPoint[], battery: BatterySample[], opts: GapOptions): SignalGap[] {
  const pts = [...points].sort((a, b) => a.t - b.t);
  const bat = [...battery].sort((a, b) => a.t - b.t);
  if (!pts.length) return [];

  // every moment the phone is known to be on
  const beats = [...pts.map((p) => p.t), ...bat.map((b) => b.t)].sort((a, b) => a - b);
  const interval = median(beats.slice(1).map((t, i) => t - beats[i]).filter((d) => d > 0));
  const minGap = Math.max(opts.minGap ?? MIN_GAP, interval * GAP_FACTOR);

  const levelAt = (t: number) => {
    let level: number | undefined;
    for (const b of bat) {
      if (b.t > t) break;
      level = b.level;
    }
    return level;
  };
  const positionAt = (t: number) => {
    let p: RawPoint | undefined;
    for (const q of pts) {
      if (q.t > t) break;
      p = q;
    }
    return p;
  };

  const gaps: SignalGap[] = [];
  const consider = (start: number, end: number, ongoing: boolean) => {
    if (end - start < minGap) return;
    const before = positionAt(start);
    if (!before) return;
    const level = levelAt(start);
    let reason: GapReason | undefined;
    if (level !== undefined && level <= LOW_BATTERY) reason = 'battery';
    else if (!ongoing && end - start >= MIN_OFFLINE_GAP) {
      const after = pts.find((q) => q.t >= end);
      if (after && distance(before, after) >= MOVED_DISTANCE + (before.acc ?? 0) + (after.acc ?? 0)) reason = 'offline';
    }
    if (reason) gaps.push({ reason, start, end, ongoing, lat: before.lat, lng: before.lng, battery: level });
  };

  for (let i = 1; i < beats.length; i++) consider(beats[i - 1], beats[i], false);
  const last = beats[beats.length - 1];
  if (opts.live && opts.now > last) consider(last, opts.now, true);
  return gaps;
}
