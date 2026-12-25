/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import DashboardPage from "./page";

const mockPush = jest.fn();
const mockRefresh = jest.fn();
const mockConfirm = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
let jobStatus = "pending";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock("@/lib/hooks/useConfirm", () => ({
  useConfirm: () => mockConfirm,
}));

jest.mock("@/lib/hooks/useToast", () => ({
  useToast: () => ({
    success: mockToastSuccess,
    error: mockToastError,
    info: jest.fn(),
  }),
}));

beforeEach(() => {
  localStorage.clear();
  jest.clearAllMocks();
  jobStatus = "pending";

  global.fetch = jest.fn((url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();

    if (urlString.startsWith("/api/courses/learning?")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ courses: [] }),
      } as Response);
    }

    if (urlString === "/api/ai/config") {
      return Promise.resolve({ ok: true, json: async () => ({ tiers: [], configuredProviders: ["gemini", "openrouter"], availableModels: [{ id: "openrouter/free", displayName: "OpenRouter Free Router", provider: "openrouter", providerDisplayName: "OpenRouter" }] }) } as Response);
    }
    if (urlString === "/api/auth/me") {
      return Promise.resolve({
        ok: true,
        json: async () => ({ user: { role: "admin", subscriptionTier: "admin" } }),
      } as Response);
    }

    if (urlString === "/api/courses/diagnostic") {
      const body = JSON.parse((init?.body as string) ?? "{}");
      const profile = {
        goals: ["Use matrices in graphics"], startingLevel: "beginner", selfReportedLevel: "unsure",
        observedStrengths: [], observedGaps: ["Matrices"], assumptions: ["Rough estimate"], assessmentSkipped: false,
      };
      const data = body.action === "start"
        ? { phase: "goals", token: "goals-token", round: 1, goalOptions: ["Use matrices in graphics", "Give me a broad introduction / help me choose"] }
        : body.action === "goals"
          ? { phase: "knowledge", token: "knowledge-token", round: 2, maxRounds: 3, questions: [
            { question: "Q1", options: ["a", "b", "c", "d"] },
            { question: "Q2", options: ["a", "b", "c", "d"] },
            { question: "Q3", options: ["a", "b", "c", "d"] },
          ] }
          : { phase: "summary", round: 2, profile };
      return Promise.resolve({ ok: true, json: async () => data } as Response);
    }

    if (urlString === "/api/courses/generate") {
      jobStatus = "completed";
      return Promise.resolve({
        ok: true,
        status: 202,
        json: async () => ({ jobId: "job-1" }),
      } as Response);
    }

    if (urlString === "/api/jobs/job-1") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          job: { status: jobStatus, result: { courseId: "course-1" } },
        }),
      } as Response);
    }

    throw new Error(`Unexpected fetch ${urlString}`);
  }) as jest.Mock;
});

describe("DashboardPage", () => {
  it("opens the config modal on Generate instead of generating immediately", async () => {
    render(<DashboardPage />);

    const input = await screen.findByPlaceholderText("What do you want to learn?");
    fireEvent.change(input, { target: { value: "Linear Algebra" } });
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));

    expect(await screen.findByText("Configure your course")).toBeInTheDocument();
    expect(screen.queryByText(/Generating your course/)).not.toBeInTheDocument();
  });

  it("runs config -> assessment -> generate pipeline", async () => {
    render(<DashboardPage />);

    const input = await screen.findByPlaceholderText("What do you want to learn?");
    fireEvent.change(input, { target: { value: "Linear Algebra" } });
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));

    fireEvent.click(await screen.findByRole("button", { name: "Try free models" }));

    // Modal defaults to Standard complexity; continue to assessment
    fireEvent.click(await screen.findByRole("button", { name: "Continue to course planning" }));
    expect(await screen.findByText(/Plan your course:/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Plan my course" }));
    fireEvent.click(await screen.findByLabelText("Use matrices in graphics"));
    fireEvent.click(screen.getByRole("button", { name: "Continue to knowledge check" }));
    expect(await screen.findByText(/Q1/)).toBeInTheDocument();
    const radios = screen.getAllByRole("radio");
    fireEvent.click(radios[0]);
    fireEvent.click(radios[6]);
    fireEvent.click(radios[12]);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Review your course plan")).toBeInTheDocument();
    expect((global.fetch as jest.Mock).mock.calls.some(([url]) => url === "/api/courses/generate")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Generate course" }));

    await waitFor(() => {
      expect(mockRefresh).toHaveBeenCalled();
      expect(mockPush).toHaveBeenCalledWith("/courses/course-1/overview");
    });

    // Payload carries new fields (complexity, passingScore)
    const generateCall = (global.fetch as jest.Mock).mock.calls.find(
      ([url]) => url === "/api/courses/generate"
    );
    expect(generateCall).toBeDefined();
    const payload = JSON.parse(generateCall[1].body as string);
    expect(payload.provider).toBe("openrouter");
    expect(payload.model).toBe("openrouter/free");
    const diagnosticCall = (global.fetch as jest.Mock).mock.calls.find(([url, init]) => url === "/api/courses/diagnostic" && JSON.parse(init.body).action === "start");
    expect(JSON.parse(diagnosticCall[1].body).aiSelection).toEqual({ provider: "openrouter", model: "openrouter/free" });
    expect(payload.complexity).toBe("standard");
    expect(payload.passingScore).toBe(70);
    expect(payload.topic).toBe("Linear Algebra");
    expect(payload.learnerProfile.goals).toEqual(["Use matrices in graphics"]);
    expect(payload.learnerProfile.startingLevel).toBe("beginner");
  });
});

it("restores the dashboard configuration and resumes its assessment after refresh", async () => {
  const config = { topic: "Linear Algebra", complexity: "standard", passingScore: 70, additionalContext: "" };
  localStorage.setItem("kantigo-assessment-draft:v1", JSON.stringify({ version: 1, expiresAt: Date.now() + 60000, config }));
  localStorage.setItem("kantigo-assessment:Linear Algebra", JSON.stringify({ token: "saved-assessment", fingerprint: JSON.stringify(config) }));
  render(<DashboardPage />);
  await screen.findByText("Review your course plan");
  expect((global.fetch as jest.Mock).mock.calls.some(([url, init]) => url === "/api/courses/diagnostic" && JSON.parse(init.body).action === "resume")).toBe(true);
  expect((global.fetch as jest.Mock).mock.calls.some(([url]) => url === "/api/courses/generate")).toBe(false);
});

describe("Dashboard learning list, progress, delete and limit", () => {
  const makeLearningCourse = (
    id: string,
    overrides: Record<string, unknown> = {}
  ) => ({
    _id: id,
    title: `Course ${id}`,
    description: `Description for ${id}`,
    relation: "created",
    instructor: { name: "Alex" },
    moduleCount: 1,
    lessonCount: 4,
    progress: {
      completedCount: 1,
      totalCount: 4,
      percent: 25,
      isComplete: false,
      continueLesson: { moduleId: "mod-1", lessonId: `les-${id}`, title: "Next lesson" },
      lastVisitedAt: "2026-12-26T00:00:00.000Z",
    },
    ...overrides,
  });

  function mockLearningFetch(
    courses: Array<Record<string, unknown>>,
    user: Record<string, unknown> = { role: "user", subscriptionTier: "free" }
  ) {
    global.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith("/api/courses/learning?")) {
        return {
          ok: true,
          json: async () => ({
            courses,
            pagination: { page: 1, limit: 10, total: courses.length, pages: 1 },
          }),
        } as Response;
      }
      if (u === "/api/auth/me") {
        return { ok: true, json: async () => ({ user }) } as Response;
      }
      if (u.startsWith("/api/courses/") && init?.method === "DELETE") {
        return { ok: true, json: async () => ({ message: "Deleted" }) } as Response;
      }
      throw new Error(`Unexpected fetch ${u}`);
    }) as jest.Mock;
  }

  it("shows created and joined courses with relation, progress, Continue link, and delete only for created courses", async () => {
    mockConfirm.mockResolvedValue(true);
    mockLearningFetch([
      makeLearningCourse("c1", {
        title: "My Python Course",
        relation: "created",
        instructor: { name: "Me" },
      }),
      makeLearningCourse("c2", {
        title: "Joined Rust Course",
        relation: "joined",
        instructor: { name: "Sam" },
        progress: {
          completedCount: 2,
          totalCount: 4,
          percent: 50,
          isComplete: false,
          continueLesson: { moduleId: "mod-2", lessonId: "les-rust", title: "Ownership" },
          lastVisitedAt: "2026-12-26T00:00:00.000Z",
        },
      }),
      makeLearningCourse("c3", {
        title: "Generating Biology",
        relation: "created",
        lessonCount: 0,
        syllabusStatus: "generating",
        progress: {
          completedCount: 0,
          totalCount: 0,
          percent: 0,
          isComplete: false,
          continueLesson: null,
          lastVisitedAt: null,
        },
      }),
    ]);

    render(<DashboardPage />);

    expect(await screen.findByRole("link", { name: "My Python Course" })).toHaveAttribute(
      "href",
      "/courses/c1/overview"
    );
    expect(screen.getByRole("link", { name: "Joined Rust Course" })).toHaveAttribute(
      "href",
      "/courses/c2/overview"
    );
    expect(screen.getByText("1 of 4 lessons done")).toBeInTheDocument();
    expect(screen.getByText("2 of 4 lessons done")).toBeInTheDocument();
    expect(screen.getByText("Joined")).toBeInTheDocument();
    expect(screen.getAllByText("Created")).toHaveLength(2);
    expect(screen.queryByText(/0 of 0/)).not.toBeInTheDocument();

    const continueLinks = screen.getAllByRole("link", { name: "Continue" });
    expect(continueLinks.map((l) => l.getAttribute("href"))).toEqual([
      "/courses/c1/modules/mod-1/lessons/les-c1",
      "/courses/c2/modules/mod-2/lessons/les-rust",
    ]);

    // Only the 2 created courses have a Course actions (Delete) menu; joined course does not
    const actionButtons = screen.getAllByRole("button", { name: /Course actions for/i });
    expect(actionButtons).toHaveLength(2);
    expect(
      screen.getByRole("button", { name: "Course actions for My Python Course" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Course actions for Generating Biology" })
    ).toBeInTheDocument();

    // No nested interactive elements (buttons are not inside links or clickable divs)
    for (const btn of actionButtons) {
      expect(btn.closest("a")).toBeNull();
    }
  });

  it("counts only created courses toward the free course limit", async () => {
    // 4 created + 3 joined = 7 total, still under the 5 created-course limit
    mockLearningFetch([
      makeLearningCourse("cr-1", { relation: "created" }),
      makeLearningCourse("cr-2", { relation: "created" }),
      makeLearningCourse("cr-3", { relation: "created" }),
      makeLearningCourse("cr-4", { relation: "created" }),
      makeLearningCourse("jn-1", { relation: "joined" }),
      makeLearningCourse("jn-2", { relation: "joined" }),
      makeLearningCourse("jn-3", { relation: "joined" }),
    ]);

    render(<DashboardPage />);

    await screen.findByRole("link", { name: "Course cr-1" });
    expect(
      screen.queryByText(/reached the limit of 5 generated courses/i)
    ).not.toBeInTheDocument();

    const input = screen.getByPlaceholderText("What do you want to learn?");
    fireEvent.change(input, { target: { value: "Rust" } });
    expect(screen.getByRole("button", { name: "Generate" })).toBeEnabled();
  });

  it("enforces the free course limit when 5 created courses exist", async () => {
    mockLearningFetch([
      makeLearningCourse("cr-1", { relation: "created" }),
      makeLearningCourse("cr-2", { relation: "created" }),
      makeLearningCourse("cr-3", { relation: "created" }),
      makeLearningCourse("cr-4", { relation: "created" }),
      makeLearningCourse("cr-5", { relation: "created" }),
    ]);

    render(<DashboardPage />);

    await screen.findByRole("link", { name: "Course cr-1" });
    expect(
      screen.getByText(/reached the limit of 5 generated courses/i)
    ).toBeInTheDocument();
  });
});
