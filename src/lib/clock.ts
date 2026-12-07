export interface Clock { now(): Date }
export const systemClock: Clock = { now: () => new Date() };
export class FakeClock implements Clock {
  constructor(private t: Date) {}
  now() { return new Date(this.t); }
  set(t: Date) { this.t = new Date(t); }
  advance(ms: number) { this.t = new Date(this.t.getTime() + ms); }
}
