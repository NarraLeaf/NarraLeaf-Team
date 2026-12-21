/**
 * How fast one caller may do one thing: a burst, and then a steady rate.
 *
 * For the few calls here whose cost is not their own — a chat message is told to every member
 * with the channel open and pushed to every browser of everybody it names, so one account sending
 * as fast as a socket carries them is work for the whole project and for every push service
 * behind it. A bucket of `burst` tokens refilled at `perSecond`: an ordinary conversation never
 * notices it, and a loop empties it in the first second and is then held to the rate.
 *
 * Kept in memory and per process. It is a brake rather than a record: a restart forgives
 * everybody, which costs nothing worth a table.
 */
interface Bucket {
  tokens: number;
  at: number;
}

/** Past this many callers the ones whose bucket has refilled are forgotten, so the map is bounded by who is active. */
const SWEEP_AT = 4096;

export class Pace {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
  ) {}

  /** Whether `key` may go now. Takes a token when it may. */
  take(key: string, now = Date.now()): boolean {
    const bucket = this.buckets.get(key);
    const tokens = bucket === undefined ? this.burst : Math.min(this.burst, bucket.tokens + (Math.max(0, now - bucket.at) / 1000) * this.perSecond);
    if (tokens < 1) {
      // Kept as it was: a refusal neither costs a token nor moves the clock a refill is counted from.
      return false;
    }
    this.buckets.set(key, { tokens: tokens - 1, at: now });
    if (this.buckets.size > SWEEP_AT) this.sweep(now);
    return true;
  }

  private sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + ((now - bucket.at) / 1000) * this.perSecond >= this.burst) this.buckets.delete(key);
    }
  }
}
