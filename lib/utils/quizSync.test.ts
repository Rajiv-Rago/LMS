import { quizSync, type QuizReply } from "./quizSync";

const ok = (draftRevision: number): QuizReply => ({
  ok: true,
  status: 200,
  data: { draftRevision },
});
const conflict = (
  draftRevision: number,
  answers: Record<string, number>
): QuizReply => ({
  ok: false,
  status: 409,
  data: { draftRevision, answers },
});

function setup(send: jest.Mock) {
  const onAnswers = jest.fn();
  const onSaveError = jest.fn();
  const sync = quizSync({
    revision: 4,
    answers: { q1: 0 },
    send,
    onAnswers,
    onSaveError,
  });
  return { sync, onAnswers, onSaveError };
}

describe("quizSync", () => {
  it("sends one save at a time with the next revision, then the latest answers", async () => {
    let release!: (reply: QuizReply) => void;
    const send = jest
      .fn()
      .mockImplementationOnce(
        () => new Promise<QuizReply>((resolve) => (release = resolve))
      )
      .mockResolvedValue(ok(6));
    const { sync } = setup(send);

    const saved = sync.pick("q2", 1);
    sync.pick("q3", 2);
    sync.pick("q2", 3);
    expect(send).toHaveBeenCalledTimes(1);
    release(ok(5));
    await saved;

    expect(send.mock.calls[1]).toEqual([
      "save",
      { draftRevision: 6, answers: { q1: 0, q2: 3, q3: 2 } },
    ]);
  });

  it("applies only unsaved picks on top of the server's draft", async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce(conflict(9, { q1: 2, q4: 1 }))
      .mockResolvedValue(ok(10));
    const { sync, onAnswers } = setup(send);

    await sync.pick("q2", 1);

    // q1 was not changed here, so the server's value wins
    expect(send.mock.calls[1][1]).toEqual({
      draftRevision: 10,
      answers: { q1: 2, q2: 1, q4: 1 },
    });
    expect(onAnswers).toHaveBeenCalledWith({ q1: 2, q2: 1, q4: 1 });
  });

  it("keeps answers marked unsaved until a retry succeeds", async () => {
    const send = jest
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(ok(5));
    const { sync, onSaveError } = setup(send);

    await sync.pick("q2", 1);
    expect(onSaveError).toHaveBeenLastCalledWith("Check your connection.");

    await sync.retry();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1].answers).toEqual({ q1: 0, q2: 1 });
    expect(onSaveError).toHaveBeenLastCalledWith(null);

    await sync.retry();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("retries at once if the connection returns while a save is still failing", async () => {
    let fail!: (error: Error) => void;
    const send = jest
      .fn()
      .mockImplementationOnce(
        () => new Promise<QuizReply>((_, reject) => (fail = reject))
      )
      .mockResolvedValue(ok(5));
    const { sync } = setup(send);

    const saved = sync.pick("q2", 1);
    sync.retry();
    fail(new Error("offline"));
    await saved;

    expect(send).toHaveBeenCalledTimes(2);
  });

  it("submits only after the save in flight has finished", async () => {
    let release!: (reply: QuizReply) => void;
    const send = jest
      .fn()
      .mockImplementationOnce(
        () => new Promise<QuizReply>((resolve) => (release = resolve))
      )
      .mockResolvedValue({ ok: true, status: 200, data: {} });
    const { sync } = setup(send);

    sync.pick("q2", 1);
    const submitted = sync.submit();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    release(ok(5));
    await submitted;

    expect(send.mock.calls[1]).toEqual([
      "submit",
      { draftRevision: 6, answers: { q1: 0, q2: 1 } },
    ]);
  });
});
