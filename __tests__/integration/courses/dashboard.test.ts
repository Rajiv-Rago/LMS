/**
 * @jest-environment jsdom
 */

import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams(),
}));

const mockAddJobs = jest.fn();
jest.mock("@/lib/hooks/useJobPoller", () => ({
  useJobPoller: () => ({ addJobs: mockAddJobs, activeCount: 0 }),
}));

const mockConfirm = jest.fn();
jest.mock("@/lib/hooks/useConfirm", () => ({
  useConfirm: () => mockConfirm,
}));

const mockToast = {
  success: jest.fn(),
  error: jest.fn(),
  warning: jest.fn(),
  info: jest.fn(),
};
jest.mock("@/lib/hooks/useToast", () => ({
  useToast: () => mockToast,
}));

function mockFetchResponses(responses: Record<string, unknown>) {
  global.fetch = jest.fn((url: string | URL | Request) => {
    const urlStr = typeof url === "string" ? url : url.toString();

    for (const [pattern, data] of Object.entries(responses)) {
      if (urlStr.includes(pattern)) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(data),
        });
      }
    }

    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    });
  }) as jest.Mock;
}

function mockFetchWithPost(
  getResponses: Record<string, unknown>,
  postResponse: { status: number; data: unknown }
) {
  global.fetch = jest.fn(
    (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();

      if (init?.method === "POST") {
        return Promise.resolve({
          ok: postResponse.status >= 200 && postResponse.status < 300,
          status: postResponse.status,
          json: () => Promise.resolve(postResponse.data),
        });
      }

      for (const [pattern, data] of Object.entries(getResponses)) {
        if (urlStr.includes(pattern)) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(data),
          });
        }
      }

      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      });
    }
  ) as jest.Mock;
}

const emptyGetResponses = {
  "/api/ai/config": {
    tiers: [],
    configuredProviders: [],
    availableModels: [],
  },
  "/api/courses/learning": { courses: [] },
};

const populatedGetResponses = {
  "/api/courses/learning": {
    courses: [
      {
        _id: "gen-1",
        title: "Python Mastery",
        description: "Learn Python from scratch",
        relation: "created",
        instructor: { name: "Alex" },
        moduleCount: 1,
        lessonCount: 2,
        progress: {
          completedCount: 1,
          totalCount: 2,
          percent: 50,
          isComplete: false,
          continueLesson: { moduleId: "mod-1", lessonId: "les-2", title: "Functions" },
          lastVisitedAt: "2026-12-26T00:00:00.000Z",
        },
      },
      {
        _id: "enr-1",
        title: "Web Dev 101",
        description: "Intro to web development",
        relation: "joined",
        instructor: { name: "Jane" },
        moduleCount: 1,
        lessonCount: 1,
        progress: {
          completedCount: 0,
          totalCount: 1,
          percent: 0,
          isComplete: false,
          continueLesson: { moduleId: "mod-2", lessonId: "les-1", title: "HTML" },
          lastVisitedAt: null,
        },
      },
    ],
  },
};

// Dynamic import to avoid issues with mock hoisting
let DashboardPage: React.ComponentType;

beforeAll(async () => {
  const mod = await import("@/app/(dashboard)/dashboard/page");
  DashboardPage = mod.default;
});

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("DashboardPage", () => {
  describe("rendering", () => {
    it("renders generation input with placeholder text", async () => {
      mockFetchResponses(emptyGetResponses);
      render(React.createElement(DashboardPage));
      await waitFor(() => {
        expect(
          screen.getByPlaceholderText("What do you want to learn?")
        ).toBeInTheDocument();
      });
    });

    it("does not render skill level pills (removed)", async () => {
      mockFetchResponses(emptyGetResponses);
      render(React.createElement(DashboardPage));
      await waitFor(() => {
        expect(
          screen.getByPlaceholderText("What do you want to learn?")
        ).toBeInTheDocument();
      });
      expect(screen.queryByText("Beginner")).not.toBeInTheDocument();
      expect(screen.queryByText("Intermediate")).not.toBeInTheDocument();
      expect(screen.queryByText("Advanced")).not.toBeInTheDocument();
    });

    it("renders My Courses section and generated course cards", async () => {
      mockFetchResponses(populatedGetResponses);
      render(React.createElement(DashboardPage));
      await waitFor(() => {
        expect(screen.getByText("My Courses")).toBeInTheDocument();
      });
      expect(screen.getByText("Python Mastery")).toBeInTheDocument();
    });

    it("shows welcome message when no courses exist", async () => {
      mockFetchResponses(emptyGetResponses);
      render(React.createElement(DashboardPage));
      await waitFor(() => {
        expect(screen.getByText(/start learning/i)).toBeInTheDocument();
      });
    });

    it("shows topic suggestion chips when no courses exist", async () => {
      mockFetchResponses(emptyGetResponses);
      render(React.createElement(DashboardPage));
      await waitFor(() => {
        expect(screen.getByText("Python for Beginners")).toBeInTheDocument();
      });
    });

    it("does not render teacher-specific elements", async () => {
      mockFetchResponses(emptyGetResponses);
      render(React.createElement(DashboardPage));
      await waitFor(() => {
        expect(
          screen.getByPlaceholderText("What do you want to learn?")
        ).toBeInTheDocument();
      });
      expect(screen.queryByText(/total students/i)).not.toBeInTheDocument();
    });
  });

  describe("generation wiring", () => {
    it("opens the config modal on Generate without calling the API yet", async () => {
      mockFetchWithPost(emptyGetResponses, {
        status: 202,
        data: { jobId: "test-123" },
      });
      render(React.createElement(DashboardPage));

      await waitFor(() => {
        expect(
          screen.getByPlaceholderText("What do you want to learn?")
        ).toBeInTheDocument();
      });

      fireEvent.change(
        screen.getByPlaceholderText("What do you want to learn?"),
        { target: { value: "Python basics" } }
      );
      fireEvent.click(screen.getByRole("button", { name: /^Generate$/ }));

      await waitFor(() => {
        expect(screen.getByText("Configure your course")).toBeInTheDocument();
      });
      expect(global.fetch).not.toHaveBeenCalledWith(
        "/api/courses/generate",
        expect.anything()
      );
    });

    it("calls POST /api/courses/generate after config + skipped assessment", async () => {
      mockFetchWithPost(emptyGetResponses, {
        status: 202,
        data: { jobId: "test-123" },
      });
      render(React.createElement(DashboardPage));

      await waitFor(() => {
        expect(
          screen.getByPlaceholderText("What do you want to learn?")
        ).toBeInTheDocument();
      });

      fireEvent.change(
        screen.getByPlaceholderText("What do you want to learn?"),
        { target: { value: "Python basics" } }
      );
      fireEvent.click(screen.getByRole("button", { name: /^Generate$/ }));

      fireEvent.click(await screen.findByRole("button", { name: "Continue to course planning" }));
      fireEvent.click(await screen.findByRole("button", { name: "Skip to course plan" }));
      fireEvent.click(await screen.findByRole("button", { name: "Generate course" }));

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith(
          "/api/courses/generate",
          expect.objectContaining({
            method: "POST",
            body: expect.stringContaining("Python basics"),
          })
        );
      });

      const call = (global.fetch as jest.Mock).mock.calls.find(
        ([url, init]) => url === "/api/courses/generate" && init?.method === "POST"
      );
      const payload = JSON.parse(call[1].body as string);
      expect(payload.complexity).toBe("standard");
      expect(payload.passingScore).toBe(70);
      expect(payload.learnerProfile.startingLevel).toBe("beginner");
      expect(payload.learnerProfile.assessmentSkipped).toBe(true);
    });

    it("shows generating card after successful submission", async () => {
      mockFetchWithPost(emptyGetResponses, {
        status: 202,
        data: { jobId: "test-123" },
      });
      render(React.createElement(DashboardPage));

      await waitFor(() => {
        expect(
          screen.getByPlaceholderText("What do you want to learn?")
        ).toBeInTheDocument();
      });

      fireEvent.change(
        screen.getByPlaceholderText("What do you want to learn?"),
        { target: { value: "Python basics" } }
      );
      fireEvent.click(screen.getByRole("button", { name: /^Generate$/ }));

      fireEvent.click(await screen.findByRole("button", { name: "Continue to course planning" }));
      fireEvent.click(await screen.findByRole("button", { name: "Skip to course plan" }));
      fireEvent.click(await screen.findByRole("button", { name: "Generate course" }));

      await waitFor(() => {
        expect(screen.getAllByText(/generating/i).length).toBeGreaterThan(0);
      });
    });

    it("shows limit message when limit reached", async () => {
      const limitResponses = {
        "/api/courses/learning": {
          courses: Array.from({ length: 5 }, (_, i) => ({
            _id: `gen-${i}`,
            title: `Course ${i}`,
            description: "desc",
            relation: "created",
            instructor: { name: "Alex" },
            moduleCount: 0,
            lessonCount: 0,
            progress: {
              completedCount: 0,
              totalCount: 0,
              percent: 0,
              isComplete: false,
              continueLesson: null,
              lastVisitedAt: null,
            },
          })),
        },
      };
      mockFetchResponses(limitResponses);
      render(React.createElement(DashboardPage));

      await waitFor(() => {
        expect(screen.getByText(/limit/i)).toBeInTheDocument();
      });
    });
  });
});
