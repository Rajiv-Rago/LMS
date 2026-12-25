/** @jest-environment jsdom */
import { Suspense } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import QuizPage from "./page";
import { useQuizTutorVisibility } from "@/components/tutor/FloatingTutor";

// Next's router is stable across renders; a new object each time would refetch
jest.mock("next/navigation", () => {
  const router = { push: jest.fn() };
  return { useRouter: () => router };
});
jest.mock("@/components/tutor/FloatingTutor", () => ({
  useQuizTutorVisibility: jest.fn(),
}));

const mockFetch = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = mockFetch as unknown as typeof fetch;
});

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

async function renderQuizPage() {
  const params = Promise.resolve({ id: "course-1", assignmentId: "quiz-1" });
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <QuizPage params={params} />
      </Suspense>
    );
  });
}

describe("QuizPage save, resume, conflict resync, and expiry", () => {
  it("shows Resume Quiz for an incomplete untimed attempt, restores saved answers, and saves on click", async () => {
    mockFetch
      .mockImplementationOnce(() =>
        jsonResponse({
          quiz: {
            title: "Untimed Quiz",
            description: "Desc",
            points: 50,
            dueDate: "2026-12-31T00:00:00Z",
            questionCount: 2,
            showCorrectAnswers: false,
          },
          attempts: [
            { attemptNumber: 1, score: 0, startedAt: "2026-06-01T12:00:00Z" },
          ],
          bestScore: null,
          hasActiveAttempt: true,
        })
      )
      .mockImplementationOnce(() =>
        jsonResponse({
          answers: { q1: 1 },
          attempt: {
            draftRevision: 2,
            attemptNumber: 1,
            startedAt: "2026-06-01T12:00:00Z",
            remainingTime: null,
          },
          questions: [
            { id: "q1", question: "Q1?", options: ["A1", "B1"], points: 1 },
            { id: "q2", question: "Q2?", options: ["A2", "B2"], points: 1 },
          ],
          totalPoints: 50,
        })
      )
      .mockImplementationOnce(() => jsonResponse({ saved: true, draftRevision: 3 }));

    await renderQuizPage();

    const resumeBtn = await screen.findByRole("button", { name: "Resume Quiz" });
    fireEvent.click(resumeBtn);

    await screen.findByText("Progress: 1/2 answered");

    // Pick option A2 on Q2 -> triggers immediate save to /quiz/save with draftRevision 3
    fireEvent.click(screen.getByText("A2"));

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    const [saveUrl, saveInit] = mockFetch.mock.calls[2];
    expect(saveUrl).toBe("/api/courses/course-1/assignments/quiz-1/quiz/save");
    expect(saveInit.headers["X-Requested-With"]).toBe("XMLHttpRequest");
    expect(JSON.parse(saveInit.body)).toEqual({
      draftRevision: 3,
      attemptNumber: 1,
      answers: { q1: 1, q2: 0 },
    });
  });

  it("resyncs once on a 409 draft conflict and holds expiry submission until the retry completes", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));

    try {
      let releaseConflict!: () => void;
      const conflictReady = new Promise<void>((resolve) => {
        releaseConflict = resolve;
      });

      const callLog: string[] = [];

      mockFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (url.endsWith("/quiz")) {
          return jsonResponse({
            quiz: {
              title: "Timed Quiz",
              description: "Desc",
              points: 100,
              dueDate: "2026-12-31T00:00:00Z",
              questionCount: 1,
              timeLimit: 1,
              showCorrectAnswers: false,
            },
            attempts: [],
            bestScore: null,
            hasActiveAttempt: false,
          });
        }
        if (url.endsWith("/quiz/start")) {
          return jsonResponse({
            answers: {},
            attempt: {
              draftRevision: 0,
              attemptNumber: 1,
              startedAt: "2026-06-01T12:00:00.000Z",
              remainingTime: 1,
            },
            questions: [
              { id: "q1", question: "Q1?", options: ["Wrong", "Right"], points: 1 },
              { id: "q2", question: "Q2?", options: ["No", "Yes"], points: 1 },
            ],
            totalPoints: 100,
          });
        }
        if (url.endsWith("/quiz/save")) {
          const parsed = JSON.parse(init!.body as string);
          callLog.push(`save:${parsed.draftRevision}`);
          if (parsed.draftRevision === 1) {
            return conflictReady.then(() =>
              jsonResponse(
                { error: "Draft conflict", draftRevision: 4, answers: { q2: 1 } },
                409
              )
            );
          }
          return jsonResponse({ saved: true, draftRevision: parsed.draftRevision });
        }
        if (url.endsWith("/quiz/submit")) {
          const parsed = JSON.parse(init!.body as string);
          callLog.push(`submit:${parsed.draftRevision}`);
          return jsonResponse({
            score: 100,
            totalPoints: 100,
            percentage: 100,
            bestScore: 100,
            attemptNumber: 1,
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      await renderQuizPage();
      const startBtn = await screen.findByRole("button", { name: "Start Quiz" });
      await act(async () => {
        fireEvent.click(startBtn);
      });

      await screen.findByText("Right");

      // User selects answer -> save rev 1 starts and blocks on conflictReady
      fireEvent.click(screen.getByText("Right"));
      expect(callLog).toEqual(["save:1"]);

      // Timer expires while save rev 1 is still in flight -> submit MUST wait
      await act(async () => {
        jest.advanceTimersByTime(1500);
      });
      expect(callLog).toEqual(["save:1"]);

      // Release 409 conflict -> page resyncs to rev 5, retries save:5, THEN submits!
      await act(async () => {
        releaseConflict();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(callLog).toEqual(["save:1", "save:5", "submit:6"]);
      });
      const submitted = mockFetch.mock.calls.find(([u]) => u.endsWith("/submit"))!;
      expect(JSON.parse(submitted[1].body).answers).toEqual({ q1: 1, q2: 1 });

      await screen.findByText("100%");
    } finally {
      jest.useRealTimers();
    }
  });

  /** A timed attempt with one question, resumed from the start screen */
  async function openAttempt(
    handle: (url: string, init?: RequestInit) => ReturnType<typeof jsonResponse>
  ) {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith("/quiz/start")) {
        return jsonResponse({
          answers: {},
          attempt: { draftRevision: 0, attemptNumber: 1, remainingTime: 600 },
          questions: [{ id: "q1", question: "Q1?", options: ["Alpha", "Beta"], points: 1 }],
        });
      }
      return handle(url, init);
    });
    await renderQuizPage();
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Start Quiz" }));
    });
  }
  const info = {
    quiz: { title: "Quiz", points: 10, dueDate: "2026-12-31", questionCount: 1 },
    attempts: [],
    bestScore: null,
  };

  it("shows answers as unsaved while offline and saves them when the connection returns", async () => {
    let online = false;
    await openAttempt((url) => {
      if (url.endsWith("/quiz")) return jsonResponse(info);
      if (!online) return Promise.reject(new Error("offline"));
      return jsonResponse({ saved: true, draftRevision: 1 });
    });

    await act(async () => {
      fireEvent.click(screen.getByText("Beta"));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Answers not saved");

    online = true;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const [url, init] = mockFetch.mock.calls.at(-1)!;
    expect(url).toContain("/quiz/save");
    expect(JSON.parse(init.body).answers).toEqual({ q1: 1 });
  });

  it("corrects the countdown from the server when the tab becomes visible", async () => {
    let loaded = false;
    await openAttempt(() => {
      if (!loaded) {
        loaded = true;
        return jsonResponse(info);
      }
      return jsonResponse({
        ...info,
        attempts: [{ attemptNumber: 1 }],
        hasActiveAttempt: true,
        remainingTime: 42,
      });
    });
    expect(screen.getByText("10:00")).toBeInTheDocument();

    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(screen.getByText("0:42")).toBeInTheDocument();
  });

  it("positions the Submit Quiz bar above mobile nav with safe area, at bottom on desktop, pads the quiz list, and keeps the tutor hidden", async () => {
    await openAttempt(() => jsonResponse(info));

    const submitButton = await screen.findByRole("button", { name: "Submit Quiz" });
    const submitBar = submitButton.closest("div.fixed");
    expect(submitBar).not.toBeNull();
    expect(submitBar?.className).toContain("bottom-[calc(4rem+env(safe-area-inset-bottom))]");
    expect(submitBar?.className).toContain("lg:bottom-0");
    expect(submitBar?.className).toContain("z-40");

    const quizContainer = submitBar?.parentElement;
    expect(quizContainer?.className).toContain("pb-[calc(7rem+env(safe-area-inset-bottom))]");
    expect(quizContainer?.className).toContain("lg:pb-24");

    expect(jest.mocked(useQuizTutorVisibility)).toHaveBeenLastCalledWith(true);
  });
});
