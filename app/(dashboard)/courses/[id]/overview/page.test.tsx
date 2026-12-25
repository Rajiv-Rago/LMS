/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  progress: Record<string, unknown> | "fail" | (() => Promise<Response>);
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
      if (typeof options.progress === "function") {
        return options.progress();
      }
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

  it("shows Start learning in the top progress card for phones and sidebar for desktop, with no self-linking Edit Course button", async () => {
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

    const startLinks = screen.getAllByRole("link", { name: "Start learning" });
    expect(startLinks).toHaveLength(2);
    for (const link of startLinks) {
      expect(link).toHaveAttribute(
        "href",
        "/courses/course-1/modules/module-1/lessons/lesson-1"
      );
    }
    // Mutually exclusive display:none wrappers across lg breakpoint
    expect(startLinks.some((l) => l.parentElement?.className.includes("lg:hidden"))).toBe(true);
    expect(
      startLinks.some(
        (l) =>
          l.parentElement?.className.includes("hidden") &&
          l.parentElement?.className.includes("lg:block")
      )
    ).toBe(true);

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

    const continueLinks = screen.getAllByRole("link", { name: "Continue" });
    expect(continueLinks).toHaveLength(2);
    for (const link of continueLinks) {
      expect(link).toHaveAttribute(
        "href",
        "/courses/course-1/modules/module-1/lessons/lesson-2"
      );
    }

    const introLink = screen.getByRole("link", { name: /Intro/i });
    expect(introLink).toHaveTextContent(/Done/);
    const practiceLink = screen.getByRole("link", { name: /Practice/i });
    expect(practiceLink).not.toHaveTextContent(/Done/);
  });

  it("shows both Start/Continue and desktop Enroll (secondary) for a shared user who can also enroll, without duplicating Enroll on phones", async () => {
    mockCourseOverview({
      permissions: {
        canEdit: false,
        canEnroll: true,
        isEnrolled: false,
        isInstructor: false,
        isSharedWith: true,
      },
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

    await screen.findByText("0 of 2 lessons done");
    expect(screen.getAllByRole("link", { name: "Start learning" })).toHaveLength(2);

    const enrollButtons = screen.getAllByRole("button", { name: "Enroll for Free" });
    expect(enrollButtons).toHaveLength(2);

    const desktopEnroll = enrollButtons.find(
      (b) => b.className.includes("hidden") && b.className.includes("lg:inline-flex")
    );
    expect(desktopEnroll).toBeDefined();
    // Secondary styling so Start learning remains primary
    expect(desktopEnroll?.className).toContain("bg-zinc-100");

    const mobileEnroll = enrollButtons.find((b) =>
      b.closest("div.sticky")?.className.includes("lg:hidden")
    );
    expect(mobileEnroll).toBeDefined();
  });

  it("expands only the module holding continueLesson by default, or the first module if none", async () => {
    const threeModules = [
      {
        _id: "module-1",
        title: "Module 1",
        order: 0,
        isPublished: true,
        lessons: [{ _id: "lesson-1", title: "Lesson 1", contentType: "text", order: 0 }],
      },
      {
        _id: "module-2",
        title: "Module 2",
        order: 1,
        isPublished: true,
        lessons: [{ _id: "lesson-2", title: "Lesson 2", contentType: "text", order: 0 }],
      },
      {
        _id: "module-3",
        title: "Module 3",
        order: 2,
        isPublished: true,
        lessons: [{ _id: "lesson-3", title: "Lesson 3", contentType: "text", order: 0 }],
      },
    ];

    mockCourseOverview({
      modules: threeModules,
      progress: {
        completedLessonIds: ["lesson-1"],
        completedCount: 1,
        totalCount: 3,
        percent: 33,
        isComplete: false,
        continueLesson: { moduleId: "module-2", lessonId: "lesson-2", title: "Lesson 2" },
        lastVisitedAt: "2026-12-26T00:00:00.000Z",
      },
    });

    const { unmount } = render(<CourseOverviewPage params={params} />);

    expect(await screen.findByRole("link", { name: "Lesson 2" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Lesson 1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Lesson 3" })).not.toBeInTheDocument();

    unmount();

    // When there is no continueLesson (complete), expands only the first module
    mockCourseOverview({
      modules: threeModules,
      progress: {
        completedLessonIds: ["lesson-1", "lesson-2", "lesson-3"],
        completedCount: 3,
        totalCount: 3,
        percent: 100,
        isComplete: true,
        continueLesson: null,
        lastVisitedAt: "2026-12-26T00:00:00.000Z",
      },
    });

    render(<CourseOverviewPage params={params} />);
    expect(await screen.findByRole("link", { name: /Lesson 1/i })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Lesson 2/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Lesson 3/i })).not.toBeInTheDocument();
  });

  it("does not collapse a module the user opened when progress arrives late", async () => {
    let resolveProgress!: (res: Response) => void;
    const threeModules = [
      {
        _id: "module-1",
        title: "Module 1",
        order: 0,
        isPublished: true,
        lessons: [{ _id: "lesson-1", title: "Lesson 1", contentType: "text", order: 0 }],
      },
      {
        _id: "module-2",
        title: "Module 2",
        order: 1,
        isPublished: true,
        lessons: [{ _id: "lesson-2", title: "Lesson 2", contentType: "text", order: 0 }],
      },
      {
        _id: "module-3",
        title: "Module 3",
        order: 2,
        isPublished: true,
        lessons: [{ _id: "lesson-3", title: "Lesson 3", contentType: "text", order: 0 }],
      },
    ];

    mockCourseOverview({
      modules: threeModules,
      progress: () =>
        new Promise<Response>((resolve) => {
          resolveProgress = resolve;
        }),
    });

    render(<CourseOverviewPage params={params} />);
    await screen.findByText("Module 3");

    // User opens Module 3 before progress resolves
    fireEvent.click(screen.getByRole("button", { name: /Module 3/i }));
    expect(screen.getByRole("link", { name: "Lesson 3" })).toBeInTheDocument();

    // Progress arrives late pointing to Module 2
    resolveProgress({
      ok: true,
      status: 200,
      json: async () => ({
        completedLessonIds: ["lesson-1"],
        completedCount: 1,
        totalCount: 3,
        percent: 33,
        isComplete: false,
        continueLesson: { moduleId: "module-2", lessonId: "lesson-2", title: "Lesson 2" },
        lastVisitedAt: "2026-12-26T00:00:00.000Z",
      }),
    } as Response);

    expect(await screen.findByText("1 of 3 lessons done")).toBeInTheDocument();
    // Module 3 must remain open
    expect(screen.getByRole("link", { name: "Lesson 3" })).toBeInTheDocument();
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
    expect(screen.getAllByText("Course complete")).toHaveLength(2);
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
