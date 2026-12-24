/** Who runs and who waits. No I/O and no clock of its own. */

export interface Clock {
  /** Calls `fire` after `ms`; the answer cancels it. */
  after(ms: number, fire: () => void): () => void;
}

export interface QueueLimits {
  maxRunning: number;
  maxWaiting: number;
  maxPerCaller: number;
  maxWaitMs: number;
}

export type Turn = "started" | "expired" | "left" | "closed";
export type NoRoom = "queue_full" | "caller_limit" | "shutting_down";

export interface Place {
  /** Whether the job had to wait when it came in. */
  readonly queued: boolean;
  readonly turn: Promise<Turn>;
  /** Gives up a waiting place or frees a running one. Safe to repeat. */
  leave(): void;
}

export class ScanQueue {
  private running = 0;
  private closed = false;
  private readonly waiting: Array<(turn: "started" | "closed") => void> = [];
  private readonly callers = new Map<string, number>();

  constructor(
    private readonly limits: QueueLimits,
    private readonly clock: Clock,
  ) {}

  /** A place for this caller, or why there is none. */
  enter(callerId: string, waitMs = this.limits.maxWaitMs): Place | NoRoom {
    const held = this.callers.get(callerId) ?? 0;
    if (this.closed) return "shutting_down";
    if (held >= this.limits.maxPerCaller) return "caller_limit";
    const queued = this.running >= this.limits.maxRunning;
    if (queued && this.waiting.length >= this.limits.maxWaiting) {
      return "queue_full";
    }
    this.callers.set(callerId, held + 1);

    let state: "waiting" | "running" | "gone" = "waiting";
    let settle: (turn: Turn) => void = () => {};
    const turn = new Promise<Turn>((resolve) => (settle = resolve));
    let stopTimer = () => {};
    const forget = () => {
      state = "gone";
      stopTimer();
      const left = this.callers.get(callerId)! - 1;
      if (left === 0) this.callers.delete(callerId);
      else this.callers.set(callerId, left);
    };
    const start = () => {
      state = "running";
      this.running += 1;
      stopTimer();
      settle("started");
    };
    const wake = (answer: "started" | "closed") => {
      if (answer === "started") return start();
      forget();
      settle(answer);
    };
    const giveUp = (why: "expired" | "left") => {
      this.waiting.splice(this.waiting.indexOf(wake), 1);
      forget();
      settle(why);
    };

    if (queued) {
      this.waiting.push(wake);
      stopTimer = this.clock.after(
        Math.min(waitMs, this.limits.maxWaitMs),
        () => giveUp("expired"),
      );
    } else {
      start();
    }

    const leave = () => {
      if (state === "waiting") giveUp("left");
      else if (state === "running") {
        forget();
        this.running -= 1;
        this.waiting.shift()?.("started");
      }
    };
    return { queued, turn, leave };
  }

  /** Turns every waiting job away and takes no more. */
  close(): void {
    this.closed = true;
    for (const wake of this.waiting.splice(0)) wake("closed");
  }
}
