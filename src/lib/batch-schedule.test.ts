import { describe, expect, it } from 'vitest';
import { describeBatchSchedule } from './batch-schedule';

describe('describeBatchSchedule', () => {
  const now = new Date('2026-12-11T00:00:00.000Z');

  it('starts immediately when nothing is ahead', () => {
    const schedule = describeBatchSchedule({
      queuedAhead: 0,
      aheadCertificates: 0,
      running: false,
      runningCertificates: 0,
      ownCertificates: 50,
      now,
    });
    expect(schedule.position).toBe(1);
    expect(schedule.startingNow).toBe(true);
    expect(schedule.startsAt.toISOString()).toBe(now.toISOString());
    expect(schedule.finishesAt.getTime() - now.getTime()).toBe(Math.ceil(50 / 55 * 60_000));
  });

  it('places a waiting batch behind the one that is running', () => {
    const schedule = describeBatchSchedule({
      queuedAhead: 0,
      aheadCertificates: 0,
      running: true,
      runningCertificates: 800,
      ownCertificates: 800,
      now,
    });
    expect(schedule.position).toBe(1);
    expect(schedule.startingNow).toBe(false);
    const wait = Math.ceil(800 / 55 * 60_000);
    expect(schedule.startsAt.getTime() - now.getTime()).toBe(wait);
    expect(schedule.finishesAt.getTime() - schedule.startsAt.getTime()).toBe(wait);
  });
});
