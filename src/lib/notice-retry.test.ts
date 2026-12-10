import { describe, expect, it } from 'vitest';
import { noticeRetryDelayMs, variedNoticeRetryDelayMs } from './notice-retry';

describe('notice retries', () => {
  it('waits longer after each failed try, then holds at six hours', () => {
    expect(noticeRetryDelayMs(1)).toBe(15_000);
    expect(noticeRetryDelayMs(2)).toBe(60_000);
    expect(noticeRetryDelayMs(3)).toBe(5 * 60_000);
    expect(noticeRetryDelayMs(4)).toBe(15 * 60_000);
    expect(noticeRetryDelayMs(5)).toBe(60 * 60_000);
    expect(noticeRetryDelayMs(6)).toBe(6 * 60 * 60_000);
    expect(noticeRetryDelayMs(12)).toBe(6 * 60 * 60_000);
  });

  it('varies a retry around the base delay', () => {
    const samples = Array.from({ length: 20 }, () => variedNoticeRetryDelayMs(2, 0.25));
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(45_000);
    expect(Math.max(...samples)).toBeLessThanOrEqual(75_000);
    expect(new Set(samples).size).toBeGreaterThan(1);
  });
});
