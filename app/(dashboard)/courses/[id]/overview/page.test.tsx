/**
 * @jest-environment jsdom
 */

import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import CourseOverviewPage from "./page";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
}));

jest.mock("react", () => {
  const actual = jest.requireActual("react");
  return {
    ...actual,
    use: (value: unknown) => value,
  };
});

jest.mock("@/lib/hooks/useToast", () => ({
  useToast: () => ({
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  }),
}));

jest.mock("@/components/course/ShareDialog", () => ({
  __esModule: true,
  default: () => null,
}));

const params = { id: "course-1" } as unknown as Promise<{ id: string }>;

function mockCourseOverview(options: {
  permissions?: Record<string, boolean>;
  modules?: Array<Record<string, unknown>>;
  progress: Record<string, unknown> | "fail";
}) {
  const permissions = options.permissions ?? {
    canEdit: true,
    canEnroll: false,
    isEnrolled: false,
    isInstructor: true,
    isSharedWith: false,
  };
  const modules = options.modules ?? [
    {
      _id: "module-1",
      title: "Module 1",
      order: 0,
      isPublished: true,
      lessons: [
        { _id: "lesson-1", title: "Intro", contentType: "text", order: 0, isPublished: true },
        { _id: "lesson-2", title: "Practice", contentType: "text", order: 1, isPublished: true },
      ],
    },
  ];

  global.fetch = jest.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u === "/api/courses/course-1") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          course: {
            _id: "course-1",
            title: "Calculus Basics",
            description: "Learn limits and derivatives",
            instructor: { _id: "user-1", name: "Teacher" },
            enrolledCount: 2,
            accessLevel: "restricted",
            modules: [],
          },
          permissions,
        }),
      } as Response;
    }
    if (u === "/api/courses/course-1/modules") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ modules }),
      } as Response;
    }
    if (u === "/api/courses/course-1/progress") {
      if (options.progress === "fail") {
        return { ok: false, status: 500, json: async () => ({ error: "Failed" }) } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => options.progress,
      } as Response;
    }
    throw new Error(`Unexpected fetch ${u}`);
  }) as jest.Mock;
}

describe("CourseOverviewPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("shows Start learning, progress bar, and no self-linking Edit Course button when nothing is done or visited", async () => {
    mockCourseOverview({
      progress: {
        completedLessonIds: [],
        completedCount: 0,
        totalCount: 2,
        percent: 0,
        isComplete: false,
        continueLesson: { moduleId: "module-1", lessonId: "lesson-1", title: "Intro" },
        lastVisitedAt: null,
      },
    });

    render(<CourseOverviewPage params={params} />);

    expect(await screen.findByText("0 of 2 lessons done")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: /course progress/i })).toHaveAttribute(
      "aria-valuenow",
      "0"
    );

    const startLink = screen.getByRole("link", { name: "Start learning" });
    expect(startLink).toHaveAttribute(
      "href",
      "/courses/course-1/modules/module-1/lessons/lesson-1"
    );

    expect(screen.queryByRole("link", { name: /Edit Course/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open course/i })).not.toBeInTheDocument();
  });

  it("shows Continue to continueLesson and marks completed lessons in the syllabus", async () => {
    mockCourseOverview({
      progress: {
        completedLessonIds: ["lesson-1"],
        completedCount: 1,
        totalCount: 2,
        percent: 50,
        isComplete: false,
        continueLesson: { moduleId: "module-1", lessonId: "lesson-2", title: "Practice" },
        lastVisitedAt: "2026-12-26T00:00:00.000Z",
      },
    });

    render(<CourseOverviewPage params={params} />);

    expect(await screen.findByText("1 of 2 lessons done")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: /course progress/i })).toHaveAttribute(
      "aria-valuenow",
      "50"
    );

    const continueLink = screen.getByRole("link", { name: "Continue" });
    expect(continueLink).toHaveAttribute(
      "href",
      "/courses/course-1/modules/module-1/lessons/lesson-2"
    );

    const introLink = screen.getByRole("link", { name: /Intro/i });
    expect(introLink).toHaveTextContent(/Done/);
    const practiceLink = screen.getByRole("link", { name: /Practice/i });
    expect(practiceLink).not.toHaveTextContent(/Done/);
  });

  it("shows Course complete state when all published lessons are done", async () => {
    mockCourseOverview({
      progress: {
        completedLessonIds: ["lesson-1", "lesson-2"],
        completedCount: 2,
        totalCount: 2,
        percent: 100,
        isComplete: true,
        continueLesson: null,
        lastVisitedAt: "2026-12-26T00:00:00.000Z",
      },
    });

    render(<CourseOverviewPage params={params} />);

    expect(await screen.findByText("2 of 2 lessons done")).toBeInTheDocument();
    expect(screen.getByText("Course complete")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Start learning" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Continue" })).not.toBeInTheDocument();
  });

  it("shows nothing misleading when totalCount is 0", async () => {
    mockCourseOverview({
      modules: [],
      progress: {
        completedLessonIds: [],
        completedCount: 0,
        totalCount: 0,
        percent: 0,
        isComplete: false,
        continueLesson: null,
        lastVisitedAt: null,
      },
    });

    render(<CourseOverviewPage params={params} />);

    await screen.findByText("Calculus Basics");
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith("/api/courses/course-1/progress", expect.anything());
    });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByText(/0 of 0/)).not.toBeInTheDocument();
    expect(screen.queryByText("Course complete")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Start learning" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Continue" })).not.toBeInTheDocument();
  });

  it("keeps the overview working when progress fails to load", async () => {
    mockCourseOverview({ progress: "fail" });

    render(<CourseOverviewPage params={params} />);

    expect(await screen.findByText("Calculus Basics")).toBeInTheDocument();
    expect(screen.getByText("Learn limits and derivatives")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });
});
