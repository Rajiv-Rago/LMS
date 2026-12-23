import { quizQueue } from "./quizQueue";

describe("quizQueue", () => {
  it("dispatches edits immediately and waits only for the latest save on expiry", async () => {
    const enqueue = quizQueue(7);
    const calls: number[] = [];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = enqueue("save", async (current) => {
      await slow;
      expect(current()).toBe(false);
    });
    let saved!: () => void;
    const latest = enqueue("save", async (_, revision) => {
      calls.push(revision);
      await new Promise<void>((resolve) => {
        saved = resolve;
      });
    });
    expect(calls).toEqual([9]);
    const expiry = enqueue("expire", async () => {
      calls.push(10);
    });
    await Promise.resolve();
    expect(calls).toEqual([9]);
    saved();
    await Promise.all([latest, expiry]);
    expect(calls).toEqual([9, 10]);
    release();
    await first;
  });

  it("dispatches manual submit immediately during a save", async () => {
    const enqueue = quizQueue();
    let sent = false;
    const save = enqueue("save", async () => {
      await Promise.resolve();
    });
    const submit = enqueue("submit", async () => {
      sent = true;
    });
    expect(sent).toBe(true);
    await Promise.all([save, submit]);
  });

  it("resyncs once after reload and holds expiry through the retry", async () => {
    const enqueue = quizQueue(2);
    const calls: number[] = [];
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const save = enqueue("save", async (_, revision, resync) => {
      calls.push(revision);
      await delayed;
      const retry = resync(5);
      if (retry) calls.push(retry);
      expect(resync(6)).toBeUndefined();
    });
    const expiry = enqueue("expire", async () => {
      calls.push(-1);
    });
    release();
    await Promise.all([save, expiry]);
    expect(calls).toEqual([3, 6, -1]);
  });

  it("ignores delayed conflicts after another edit", async () => {
    const enqueue = quizQueue(2);
    const old = enqueue("save", async (_, __, resync) => {
      await Promise.resolve();
      expect(resync(9)).toBeUndefined();
    });
    await enqueue("save", async (_, revision) => {
      expect(revision).toBe(4);
    });
    await old;
  });

  it("still runs expiry even if the preceding save rejects", async () => {
    const enqueue = quizQueue();
    const calls: string[] = [];
    const failedSave = enqueue("save", async () => {
      calls.push("save");
      throw new Error("network");
    });
    const expiry = enqueue("expire", async () => {
      calls.push("expire");
    });
    await expect(failedSave).rejects.toThrow("network");
    await expiry;
    expect(calls).toEqual(["save", "expire"]);
  });
});
