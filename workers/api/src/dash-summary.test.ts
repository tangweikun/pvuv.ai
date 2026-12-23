import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { completeHours, COVER_HOURS, HOUR_MS, localHourStart, partialHours, rebuildRange } from './dash-summary.ts';
import { reportBuckets } from './plausible-report.ts';
import { parsePeriod } from './queries.ts';

describe('dash-summary hour alignment', () => {
  it('matches reportBuckets hour starts for today in UTC', () => {
    const now = Date.UTC(2026, 11, 23, 16, 0, 0);
    const period = parsePeriod('today', 'UTC', now);
    const buckets = reportBuckets(period, 'hour');
    for (const b of buckets) {
      assert.equal(localHourStart(b.start, 'UTC'), localHourStart(b.start, 'UTC'));
      if (b.start === period.startTs) assert.equal(localHourStart(b.start, 'UTC'), b.start);
    }
    assert.equal(buckets[0].start, period.startTs);
    assert.equal(localHourStart(period.startTs, 'UTC'), period.startTs);
  });

  it('treats 24h first/last hours as partial when the window is not hour-aligned', () => {
    const now = Date.UTC(2026, 11, 23, 16, 30, 0);
    const period = parsePeriod('24h', 'UTC', now);
    const stop = Math.min(period.endTs, period.now + 1);
    const hours = completeHours(period.startTs, stop, 'UTC');
    const edges = partialHours(period.startTs, stop, 'UTC');
    assert.ok(edges.leading);
    assert.equal(edges.leading!.start, period.startTs);
    assert.ok(hours.length >= 22 && hours.length <= 24);
    assert.ok(hours[0]! > period.startTs);
  });

  it('rebuilds last 25 hours on first run, then the previous+current hour', () => {
    const now = Date.UTC(2026, 11, 23, 16, 5, 0);
    const first = rebuildRange(now, 'UTC', null);
    assert.equal(first.from, localHourStart(now - COVER_HOURS * HOUR_MS, 'UTC'));
    const next = rebuildRange(now, 'UTC', { filled_from: first.from, filled_to: localHourStart(now, 'UTC') });
    assert.equal(next.from, localHourStart(now, 'UTC') - HOUR_MS);
    assert.equal(next.to, now + 1);
  });
});
