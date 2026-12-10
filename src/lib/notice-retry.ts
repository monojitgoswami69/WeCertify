/** Delay before the next try after a failed attempt. Attempt 1 is the first failure. */
export function noticeRetryDelayMs(attempt: number): number {
  const steps = [15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
  const index = Math.min(Math.max(1, attempt), steps.length) - 1;
  return steps[index];
}

/** Spread retries so a burst of failures does not hit Mailtrap at the same instant. */
export function variedNoticeRetryDelayMs(attempt: number, jitter: number): number {
  const base = noticeRetryDelayMs(attempt);
  const spread = Math.min(0.25, Math.max(0, jitter));
  return Math.round(base * (1 - spread + spread * 2 * Math.random()));
}
