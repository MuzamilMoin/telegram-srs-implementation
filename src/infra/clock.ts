export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };

/** Controllable clock for tests (expiry, TTL, scheduled messages, giveaways). */
export class TestClock implements Clock {
  private t: number;
  constructor(start = Date.UTC(2026, 0, 5, 10, 0, 0)) {
    this.t = start;
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}
