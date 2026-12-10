import { DEFAULT_MAILS_PER_MINUTE } from './mail-limits';

const MINUTE_MS = 60_000;

export interface BatchScheduleInput {
  queuedAhead: number;
  aheadCertificates: number;
  running: boolean;
  runningCertificates: number;
  ownCertificates: number;
  now?: Date;
}

export interface BatchSchedule {
  /** 1 means this batch is the next one the worker will pick up. */
  position: number;
  startingNow: boolean;
  startsAt: Date;
  finishesAt: Date;
}

export function describeBatchSchedule(input: BatchScheduleInput): BatchSchedule {
  const now = input.now ?? new Date();
  const position = Math.max(0, input.queuedAhead) + 1;
  const startingNow = !input.running && input.queuedAhead === 0;
  const waitingCertificates = (input.running ? Math.max(0, input.runningCertificates) : 0) + Math.max(0, input.aheadCertificates);
  const waitMs = startingNow ? 0 : Math.ceil((waitingCertificates / DEFAULT_MAILS_PER_MINUTE) * MINUTE_MS);
  const runMs = Math.ceil((Math.max(1, input.ownCertificates) / DEFAULT_MAILS_PER_MINUTE) * MINUTE_MS);
  const startsAt = new Date(now.getTime() + waitMs);
  return {
    position,
    startingNow,
    startsAt,
    finishesAt: new Date(startsAt.getTime() + runMs),
  };
}

export function formatWhen(date: Date): string {
  return date.toLocaleString('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }) + ' UTC';
}
