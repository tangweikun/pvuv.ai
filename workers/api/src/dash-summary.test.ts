import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bucketLeadingPartials, chunkRefreshRanges, completeHours, HISTORY_HOURS, HOUR_MS,
  historyFromTs, hourBuckets, isLastLocalHour, localHourStart, MAX_HOURS_PER_RUN, MAX_HOURS_PER_WINDOW,
  nextPresetRange, partialHours, pickRebuildHours,
} from './dash-summary.ts';
import { reportBuckets } from './plausible-report.ts';
import { parsePeriod } from './queries.ts';

describe('dash-summary hour alignment', () => {
  it('matches reportBuckets hour starts for today in UTC', () => {
    const now = Date.UTC(2026, 11, 23, 16, 0, 0);
    const period = parsePeriod('today', 'UTC', now);
    const buckets = reportBuckets(period, 'hour');
    for (const b of buckets) {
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

  it('chunks a 25h hole to MAX_HOURS_PER_RUN including prev+current', () => {
    const now = Date.UTC(2026, 11, 23, 16, 5, 0);
    const current = localHourStart(now, 'UTC');
    const prev = current - HOUR_MS;
    const first = pickRebuildHours(now, 'UTC', new Set());
    assert.ok(first.length <= MAX_HOURS_PER_RUN);
    assert.ok(first.includes(current));
    assert.ok(first.includes(prev));
    const present = new Set(first);
    const second = pickRebuildHours(now, 'UTC', present);
    assert.ok(second.includes(current));
    assert.ok(second.includes(prev));
    assert.ok(second.some((h) => !present.has(h)));
    const filled = new Set(hourBuckets(localHourStart(now - HISTORY_HOURS * HOUR_MS, 'UTC'), now + 1, 'UTC').map((h) => h.hour_ts));
    const done = pickRebuildHours(now, 'UTC', filled);
    assert.deepEqual(done, [prev, current]);
    const windows = chunkRefreshRanges(first, 'UTC');
    assert.ok(windows.every((w) => hourBuckets(w.from, w.to, 'UTC').length <= MAX_HOURS_PER_WINDOW));
    assert.ok(second.length <= MAX_HOURS_PER_RUN);
    assert.equal(MAX_HOURS_PER_WINDOW, 1);
    assert.equal(bucketLeadingPartials(Date.UTC(2026, 11, 23, 0, 0, 0), now, 'UTC').length, 0);
  });

  it('next 7d/30d windows match the following midnight parsePeriod', () => {
    const now = Date.UTC(2026, 11, 23, 23, 5, 0);
    const next7 = nextPresetRange('7d', now, 'UTC');
    const next30 = nextPresetRange('30d', now, 'UTC');
    assert.equal(isLastLocalHour(now, 'UTC'), true);
    assert.equal(isLastLocalHour(Date.UTC(2026, 11, 23, 22, 5, 0), 'UTC'), false);
    const midnight = Date.UTC(2026, 11, 24, 0, 3, 0);
    const p7 = parsePeriod('7d', 'UTC', midnight);
    const p30 = parsePeriod('30d', 'UTC', midnight);
    assert.equal(next7.startTs, p7.startTs);
    assert.equal(next7.endTs, p7.endTs);
    assert.equal(next30.startTs, p30.startTs);
    assert.equal(next30.endTs, p30.endTs);
  });

  it('history window includes the 30d cube start late in the day', () => {
    const now = Date.UTC(2026, 11, 23, 23, 5, 0);
    const p30 = parsePeriod('30d', 'UTC', now);
    assert.ok(historyFromTs(now, 'UTC') <= p30.startTs);
    assert.equal(HISTORY_HOURS, 31 * 24);
    const filled = new Set(
      hourBuckets(p30.startTs + HOUR_MS, now + 1, 'UTC').map((h) => h.hour_ts),
    );
    const pick = pickRebuildHours(now, 'UTC', filled);
    assert.ok(pick.includes(p30.startTs));
  });

  it('walks a DST spring-forward without duplicating hour_ts', () => {
    const start = Date.parse('2026-03-08T06:00:00Z');
    const end = Date.parse('2026-03-08T08:00:00Z');
    const hours = hourBuckets(start, end, 'America/New_York');
    const ids = hours.map((h) => h.hour_ts);
    assert.equal(ids.length, new Set(ids).size);
    assert.ok(hours.length >= 1 && hours.length <= 3);
    for (const h of hours) assert.ok(h.end > h.start);
  });
});
