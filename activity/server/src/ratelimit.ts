/**
 * Fixed-window request counter keyed by an arbitrary string (client IP, user ID).
 * Memory is bounded: expired windows are swept once the table grows.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Returns true when the request is allowed (and counts it). */
  allow(key: string, now: number): boolean {
    if (this.windows.size >= this.maxKeys) this.sweep(now);
    const entry = this.windows.get(key);
    if (entry === undefined || now - entry.start >= this.windowMs) {
      if (entry === undefined && this.windows.size >= this.maxKeys) return false;
      this.windows.set(key, { start: now, count: 1 });
      return true;
    }
    if (entry.count >= this.limit) return false;
    entry.count++;
    return true;
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.windows) {
      if (now - entry.start >= this.windowMs) this.windows.delete(key);
    }
  }
}
