/**
 * How many of one costly thing may be under way at once: so many for an account,
 * and so many for the server.
 *
 * For work whose cost is held for as long as a request lasts and is the size the
 * caller chose, such as a project package arriving: each is up to eight gibibytes
 * on the server's disk until its request ends, and nothing else counted them, so
 * an account allowed to make projects could have as many arriving as it opened
 * connections.
 */
export class Turns {
  private readonly held = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly most: number,
    private readonly mostEach: number,
  ) {}

  /**
   * Take a turn for `key`. Answers the function that gives it back, or undefined
   * when this key has as many as one may or the server has as many as it takes.
   */
  take(key: string): (() => void) | undefined {
    const mine = this.held.get(key) ?? 0;
    if (mine >= this.mostEach || this.total >= this.most) return undefined;
    this.held.set(key, mine + 1);
    this.total += 1;
    let taken = true;
    return () => {
      if (!taken) return;
      taken = false;
      this.total -= 1;
      const left = (this.held.get(key) ?? 1) - 1;
      if (left <= 0) this.held.delete(key);
      else this.held.set(key, left);
    };
  }
}
