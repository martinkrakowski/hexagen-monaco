import { describe, expect, it } from "vitest";
import { SerialQueue } from "./serial-queue";

describe("SerialQueue", () => {
  it("runs one key in order, also after a failure, and other keys meanwhile", async () => {
    const queue = new SerialQueue();
    const log: string[] = [];
    let release = () => {};
    const first = queue.run("a", async () => {
      await new Promise<void>((resolve) => (release = resolve));
      log.push("a1");
      throw new Error("a1 failed");
    });
    const second = queue.run("a", async () => log.push("a2"));
    await queue.run("b", async () => log.push("b1"));
    release();

    await expect(first).rejects.toThrow("a1 failed");
    await second;
    expect(log).toEqual(["b1", "a1", "a2"]);
  });
});
