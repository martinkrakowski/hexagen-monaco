import { describe, expect, it } from "vitest";

import { ScanQueue, type Clock, type Place } from "../src/queue.js";

class FakeClock implements Clock {
  private time = 0;
  private readonly timers = new Set<{ at: number; fire: () => void }>();

  after(ms: number, fire: () => void): () => void {
    const timer = { at: this.time + ms, fire };
    this.timers.add(timer);
    return () => this.timers.delete(timer);
  }

  advance(ms: number): void {
    this.time += ms;
    for (const timer of [...this.timers]) {
      if (timer.at <= this.time && this.timers.delete(timer)) timer.fire();
    }
  }
}

const limits = {
  maxRunning: 2,
  maxWaiting: 8,
  maxPerCaller: 2,
  maxWaitMs: 60_000,
};

function place(queue: ScanQueue, caller: string, waitMs?: number): Place {
  const answer = queue.enter(caller, waitMs);
  if (typeof answer === "string") throw new Error(answer);
  return answer;
}

function filled(clock = new FakeClock()): [ScanQueue, Place[], FakeClock] {
  const queue = new ScanQueue(limits, clock);
  const places = Array.from({ length: 10 }, (_, n) => place(queue, `c${n}`));
  return [queue, places, clock];
}

describe("the queue", () => {
  it("runs two, holds eight and refuses the eleventh", () => {
    const [queue, places] = filled();
    expect(places.map((one) => one.queued)).toEqual(
      [false, false].concat(Array(8).fill(true)),
    );
    expect(queue.enter("other")).toBe("queue_full");
  });

  it("refuses the third job of one caller and takes another caller's", () => {
    const queue = new ScanQueue(limits, new FakeClock());
    place(queue, "same");
    place(queue, "same");
    expect(queue.enter("same")).toBe("caller_limit");
    expect(place(queue, "other").queued).toBe(true);
  });

  it("starts the longest waiting job when one ends, once", async () => {
    const [queue, places] = filled();
    places[0]!.leave();
    places[0]!.leave();
    await expect(places[2]!.turn).resolves.toBe("started");
    expect(place(queue, "new").queued).toBe(true);
    expect(queue.enter("more")).toBe("queue_full");
  });

  it("drops a job after the longest wait and frees its place", async () => {
    const [queue, places, clock] = filled();
    clock.advance(59_999);
    expect(queue.enter("more")).toBe("queue_full");
    clock.advance(1);
    await expect(places[2]!.turn).resolves.toBe("expired");
    expect(place(queue, "c2").queued).toBe(true);
  });

  it("takes a shorter wait from the caller, never a longer one", async () => {
    const clock = new FakeClock();
    const queue = new ScanQueue({ ...limits, maxRunning: 1 }, clock);
    place(queue, "a");
    const short = place(queue, "b", 1_000);
    const long = place(queue, "c", 120_000);
    clock.advance(1_000);
    await expect(short.turn).resolves.toBe("expired");
    clock.advance(59_000);
    await expect(long.turn).resolves.toBe("expired");
  });

  it("frees the place of a waiting job that leaves", async () => {
    const [queue, places] = filled();
    places[5]!.leave();
    await expect(places[5]!.turn).resolves.toBe("left");
    expect(place(queue, "new").queued).toBe(true);
  });

  it("turns every waiting job away when closed, and takes no more", async () => {
    const [queue, places] = filled();
    queue.close();
    await expect(places[9]!.turn).resolves.toBe("closed");
    places[0]!.leave();
    await expect(places[2]!.turn).resolves.toBe("closed");
    expect(queue.enter("late")).toBe("shutting_down");
  });
});
