import { ToolError } from "./errors.js";

/** Per-principal token bucket. Writes get a stricter bucket than reads. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; last: number }>();
  constructor(private perMinute: number, private now: () => number = Date.now) {}

  consume(key: string) {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, last: t };
    const refill = ((t - b.last) / 60_000) * this.perMinute;
    b.tokens = Math.min(this.perMinute, b.tokens + refill);
    b.last = t;
    if (b.tokens < 1) {
      const wait = Math.ceil(((1 - b.tokens) / this.perMinute) * 60_000);
      this.buckets.set(key, b);
      throw new ToolError("RATE_LIMITED", "Too many calls. Slow down and retry later.", true, wait);
    }
    b.tokens -= 1;
    this.buckets.set(key, b);
  }
}
