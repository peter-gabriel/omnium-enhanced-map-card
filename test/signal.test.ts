import { describe, expect, it } from 'vitest';
import { findGaps, type BatterySample } from '../src/signal';
import type { RawPoint } from '../src/track';

const MONACO = { lat: 43.7384, lng: 7.4246 };
const MIN = 60_000;
const north = (m: number) => ({ lat: MONACO.lat + m / 111_320, lng: MONACO.lng });

/** a report every 4 minutes from `from` to `to` (minutes), moving `speed` m/min */
function reports(from: number, to: number, speed = 0, start = 0): RawPoint[] {
  const out: RawPoint[] = [];
  for (let m = from; m <= to; m += 4) out.push({ ...north(start + (m - from) * speed), t: m * MIN, acc: 12 });
  return out;
}

describe('findGaps', () => {
  it('reports a silence after the battery ran out', () => {
    const pts = [...reports(0, 120), ...reports(162, 180)];
    const battery: BatterySample[] = [
      { t: 60 * MIN, level: 8 },
      { t: 115 * MIN, level: 2 },
      { t: 124 * MIN, level: 0 },
      { t: 162 * MIN, level: 1 },
    ];
    const gaps = findGaps(pts, battery, { now: 180 * MIN, live: true });
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ reason: 'battery', start: 124 * MIN, end: 162 * MIN, ongoing: false, battery: 0 });
  });

  it('keeps a battery silence open while the phone is still off', () => {
    const pts = reports(0, 120);
    const battery = [{ t: 118 * MIN, level: 1 }];
    const gaps = findGaps(pts, battery, { now: 200 * MIN, live: true });
    expect(gaps).toEqual([expect.objectContaining({ reason: 'battery', start: 120 * MIN, end: 200 * MIN, ongoing: true })]);
    // in a window that already ended nothing is going on
    expect(findGaps(pts, battery, { now: 200 * MIN, live: false })).toEqual([]);
  });

  it('reports a phone that moved without reporting', () => {
    const pts = [...reports(0, 40), ...reports(100, 120, 0, 8_000)];
    const gaps = findGaps(pts, [{ t: 0, level: 80 }], { now: 120 * MIN, live: true });
    expect(gaps).toEqual([expect.objectContaining({ reason: 'offline', start: 40 * MIN, end: 100 * MIN })]);
  });

  it('needs a longer silence to call a moving phone offline', () => {
    const pts = [...reports(0, 40), ...reports(60, 80, 0, 8_000)];
    expect(findGaps(pts, [{ t: 0, level: 80 }], { now: 80 * MIN, live: true })).toEqual([]);
  });

  it('ignores a quiet phone that stayed in place with battery', () => {
    const pts = [...reports(0, 40), ...reports(400, 420)];
    expect(findGaps(pts, [{ t: 0, level: 80 }], { now: 600 * MIN, live: true })).toEqual([]);
  });

  it('counts battery readings as signs of life', () => {
    // no positions for an hour, but the battery sensor kept reporting: the phone was on
    const pts = [...reports(0, 40), ...reports(100, 120, 0, 8_000)];
    const battery = Array.from({ length: 13 }, (_, i) => ({ t: (40 + i * 5) * MIN, level: 4 }));
    expect(findGaps(pts, battery, { now: 120 * MIN, live: true })).toEqual([]);
  });

  it('scales with a phone that reports rarely', () => {
    // one report every 20 min: a 40 min silence is normal for it
    const pts: RawPoint[] = [0, 20, 40, 60, 100].map((m, i) => ({ ...north(i * 1_000), t: m * MIN }));
    expect(findGaps(pts, [], { now: 100 * MIN, live: true })).toEqual([]);
  });
});
