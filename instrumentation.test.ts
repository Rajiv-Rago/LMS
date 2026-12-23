const mockConnect = jest.fn();
const mockPurge = jest.fn<Promise<unknown>, []>();
const mockStartWorker = jest.fn();
const mockCaptureException = jest.fn();

jest.mock("./lib/db", () => ({ dbConnect: mockConnect }));
jest.mock("./lib/courseTrash", () => ({ purgeExpiredCourses: mockPurge }));
jest.mock("./lib/queue/worker", () => ({ startWorker: mockStartWorker }));
jest.mock("./lib/logger", () => ({ captureException: mockCaptureException }));

const originalEnv = { ...process.env };

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
  jest.resetModules();
  process.env = { ...originalEnv };
});

async function loadRegister() {
  const mod = await import("./instrumentation");
  return mod.register;
}

describe("instrumentation register()", () => {
  it("skips startup work on non-Node runtimes (e.g. edge)", async () => {
    process.env.NEXT_RUNTIME = "edge";
    process.env.QUEUE_ENABLED = "true";
    process.env.COURSE_TRASH_AUTO_PURGE = "true";

    const register = await loadRegister();
    await register();

    expect(mockStartWorker).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockPurge).not.toHaveBeenCalled();
  });

  it("keeps automatic trash purging off by default on Node.js while still validating env", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    delete process.env.COURSE_TRASH_AUTO_PURGE;
    delete process.env.QUEUE_ENABLED;
    jest.useFakeTimers();

    const register = await loadRegister();
    await register();

    expect(mockStartWorker).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockPurge).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("fails at startup if lib/env validation fails", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.COURSE_TRASH_DAYS = "0";

    const register = await loadRegister();
    await expect(register()).rejects.toThrow(/COURSE_TRASH_DAYS/);
  });

  it("starts the queue worker when QUEUE_ENABLED=true without starting trash purge", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.QUEUE_ENABLED = "true";
    process.env.COURSE_TRASH_AUTO_PURGE = "false";
    jest.useFakeTimers();

    const register = await loadRegister();
    await register();

    expect(mockStartWorker).toHaveBeenCalledTimes(1);
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockPurge).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("starts trash cleanup once when COURSE_TRASH_AUTO_PURGE=true and retries hourly after failure", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.COURSE_TRASH_AUTO_PURGE = "true";
    delete process.env.QUEUE_ENABLED;
    jest.useFakeTimers();

    const error = new Error("purge failed");
    mockPurge
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ purgedCount: 1, failedCount: 0, skippedCount: 0 });

    const register = await loadRegister();
    await Promise.all([register(), register()]);
    await jest.advanceTimersByTimeAsync(0);

    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockPurge).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      operation: "Course trash cleanup error",
    });
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(mockConnect).toHaveBeenCalledTimes(2);
    expect(mockPurge).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(1);
  });
});
