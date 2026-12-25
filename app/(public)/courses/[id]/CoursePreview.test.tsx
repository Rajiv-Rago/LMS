/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import CoursePreview from "./CoursePreview";

const mockPush = jest.fn();
const mockRefresh = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
}));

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

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = jest.fn((url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();

    if (urlString === "/api/courses/course-1") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          course: {
            _id: "course-1",
            title: "Generated Course",
            description: "Fresh generated description",
            instructor: { _id: "user-1", name: "Teacher" },
            enrolledCount: 0,
            accessLevel: "restricted",
            modules: [],
            aiPreferences: { defaultProvider: "openai" },
          },
          permissions: {
            canEdit: true,
            canEnroll: false,
            isEnrolled: false,
            isInstructor: true,
          },
        }),
      } as Response);
    }

    if (urlString === "/api/courses/course-1/progress") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          completedLessonIds: [],
          completedCount: 0,
          totalCount: 1,
          percent: 0,
          isComplete: false,
          continueLesson: { moduleId: "module-1", lessonId: "lesson-1", title: "Lesson 1" },
          lastVisitedAt: null,
        }),
      } as Response);
    }

    return Promise.resolve({
      ok: true,
      json: async () => ({
        modules: [
          {
            _id: "module-1",
            title: "Module 1",
            order: 0,
            lessons: [{ _id: "lesson-1", title: "Lesson 1", contentType: "text", order: 0 }],
          },
        ],
      }),
    } as Response);
  }) as jest.Mock;
});

describe("CoursePreview", () => {
  it("loads generated course data without using a stale browser cache", async () => {
    render(<CoursePreview courseId="course-1" />);

    await screen.findByText("Generated Course");

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith("/api/courses/course-1", { cache: "no-store" });
      expect(global.fetch).toHaveBeenCalledWith("/api/courses/course-1/modules", { cache: "no-store" });
    });
  });

  it("lets shared-with users open lessons on a restricted course without showing an enroll button", async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string | URL | Request) => {
      const urlString = typeof url === "string" ? url : url.toString();
      if (urlString === "/api/courses/course-1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            course: {
              _id: "course-1",
              title: "Restricted Course",
              description: "Shared only",
              instructor: { _id: "user-1", name: "Teacher" },
              enrolledCount: 0,
              accessLevel: "restricted",
              modules: [],
            },
            permissions: {
              canEdit: false,
              canEnroll: false,
              isEnrolled: false,
              isInstructor: false,
              isSharedWith: true,
            },
          }),
        } as Response);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          modules: [
            {
              _id: "module-1",
              title: "Module 1",
              order: 0,
              lessons: [{ _id: "lesson-1", title: "Lesson 1", contentType: "text", order: 0 }],
            },
          ],
        }),
      } as Response);
    });

    render(<CoursePreview courseId="course-1" />);

    await screen.findByText("Restricted Course");
    expect(screen.queryByRole("button", { name: /Enroll for Free/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Shared with you/i)).toBeInTheDocument();

    fireEvent.click(screen.getByText("Module 1"));
    const lessonLink = await screen.findByRole("link", { name: "Lesson 1" });
    expect(lessonLink).toHaveAttribute(
      "href",
      "/courses/course-1/modules/module-1/lessons/lesson-1"
    );
  });

  it("shows moderation banner without enroll button for shared-with user on a moderation-removed course", async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string | URL | Request) => {
      const urlString = typeof url === "string" ? url : url.toString();
      if (urlString === "/api/courses/course-1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            course: {
              _id: "course-1",
              title: "Moderated Course",
              description: "Removed from listing",
              instructor: { _id: "user-1", name: "Teacher" },
              enrolledCount: 1,
              accessLevel: "published",
              moderationRemovedAt: "2026-01-01T00:00:00.000Z",
              modules: [],
            },
            permissions: {
              canEdit: false,
              canEnroll: false,
              isEnrolled: false,
              isInstructor: false,
              isSharedWith: true,
            },
          }),
        } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ modules: [] }) } as Response);
    });

    render(<CoursePreview courseId="course-1" />);

    await screen.findByText("Moderated Course");
    expect(screen.getByText(/removed from public listing by a moderator/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Enroll for Free/i })).not.toBeInTheDocument();
  });

  it("shows Enroll for Free and locks lesson clicks for non-enrolled users on a published course", async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string | URL | Request) => {
      const urlString = typeof url === "string" ? url : url.toString();
      if (urlString === "/api/courses/course-1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            course: {
              _id: "course-1",
              title: "Public Course",
              description: "Open course",
              instructor: { _id: "user-1", name: "Teacher" },
              enrolledCount: 3,
              accessLevel: "published",
              modules: [],
            },
            permissions: {
              canEdit: false,
              canEnroll: true,
              isEnrolled: false,
              isInstructor: false,
              isSharedWith: false,
            },
          }),
        } as Response);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          modules: [
            {
              _id: "module-1",
              title: "Module 1",
              order: 0,
              lessons: [{ _id: "lesson-1", title: "Lesson 1", contentType: "text", order: 0 }],
            },
          ],
        }),
      } as Response);
    });

    render(<CoursePreview courseId="course-1" />);

    await screen.findByText("Public Course");
    expect(screen.getAllByRole("button", { name: /Enroll for Free/i }).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByText("Module 1"));
    fireEvent.click(await screen.findByText("Lesson 1"));
    expect(mockPush).not.toHaveBeenCalled();
    expect(screen.getByText("Enroll to access this lesson")).toBeInTheDocument();
  });

  it("never shows an enroll button to editors, including in the mobile bar", async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: async () =>
          url === "/api/courses/course-1"
            ? {
                course: { _id: "course-1", title: "Admin View", description: "", instructor: null, enrolledCount: 0, accessLevel: "published", modules: [] },
                // The API reports canEnroll for admins who are neither instructor nor enrolled
                permissions: { canEdit: true, canEnroll: true, isEnrolled: false, isInstructor: false, isSharedWith: false },
              }
            : { modules: [] },
      } as Response)
    );

    render(<CoursePreview courseId="course-1" />);

    await screen.findByText("Admin View");
    expect(screen.queryByRole("button", { name: /Enroll for Free/i })).not.toBeInTheDocument();
  });

  it("links Open course to the course overview page for editors instead of Edit Course", async () => {
    render(<CoursePreview courseId="course-1" />);

    const openLink = await screen.findByRole("link", { name: "Open course" });
    expect(openLink).toHaveAttribute("href", "/courses/course-1/overview");
    expect(screen.queryByRole("link", { name: "Edit Course" })).not.toBeInTheDocument();
  });

  it("links Continue Learning to continueLesson for enrolled learners", async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string | URL | Request) => {
      const urlString = typeof url === "string" ? url : url.toString();
      if (urlString === "/api/courses/course-1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            course: {
              _id: "course-1",
              title: "Enrolled Course",
              description: "Already enrolled",
              instructor: { _id: "user-1", name: "Teacher" },
              enrolledCount: 5,
              accessLevel: "published",
              modules: [],
            },
            permissions: {
              canEdit: false,
              canEnroll: false,
              isEnrolled: true,
              isInstructor: false,
              isSharedWith: false,
            },
          }),
        } as Response);
      }
      if (urlString === "/api/courses/course-1/progress") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            completedLessonIds: ["lesson-1"],
            completedCount: 1,
            totalCount: 2,
            percent: 50,
            isComplete: false,
            continueLesson: { moduleId: "module-1", lessonId: "lesson-2", title: "Lesson 2" },
            lastVisitedAt: "2026-12-26T00:00:00.000Z",
          }),
        } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ modules: [] }) } as Response);
    });

    render(<CoursePreview courseId="course-1" />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Continue Learning" })).toHaveAttribute(
        "href",
        "/courses/course-1/modules/module-1/lessons/lesson-2"
      );
    });
  });

  it("falls back to the course overview for Continue Learning when there is no continueLesson or progress fails", async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string | URL | Request) => {
      const urlString = typeof url === "string" ? url : url.toString();
      if (urlString === "/api/courses/course-1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            course: {
              _id: "course-1",
              title: "Enrolled Course",
              description: "Already enrolled",
              instructor: { _id: "user-1", name: "Teacher" },
              enrolledCount: 5,
              accessLevel: "published",
              modules: [],
            },
            permissions: {
              canEdit: false,
              canEnroll: false,
              isEnrolled: true,
              isInstructor: false,
              isSharedWith: false,
            },
          }),
        } as Response);
      }
      if (urlString === "/api/courses/course-1/progress") {
        return Promise.resolve({
          ok: false,
          status: 500,
          json: async () => ({ error: "Failed" }),
        } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ modules: [] }) } as Response);
    });

    render(<CoursePreview courseId="course-1" />);

    const continueLink = await screen.findByRole("link", { name: "Continue Learning" });
    expect(continueLink).toHaveAttribute("href", "/courses/course-1/overview");
  });

  it("uses a sticky mobile enroll bar offset above the bottom nav so the public footer stays reachable", async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string | URL | Request) => {
      const urlString = typeof url === "string" ? url : url.toString();
      if (urlString === "/api/courses/course-1") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            course: {
              _id: "course-1",
              title: "Public Course",
              description: "Open course",
              instructor: { _id: "user-1", name: "Teacher" },
              enrolledCount: 3,
              accessLevel: "published",
              modules: [],
            },
            permissions: {
              canEdit: false,
              canEnroll: true,
              isEnrolled: false,
              isInstructor: false,
              isSharedWith: false,
            },
          }),
        } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ modules: [] }) } as Response);
    });

    render(<CoursePreview courseId="course-1" />);

    const enrollButtons = await screen.findAllByRole("button", { name: /Enroll for Free/i });
    const mobileBar = enrollButtons
      .map((btn) => btn.closest("div.sticky"))
      .find((el): el is HTMLDivElement => el !== null);
    expect(mobileBar).toBeDefined();
    expect(mobileBar?.className).toContain("bottom-[var(--bottom-nav-h,0px)]");
    expect(mobileBar?.className).toContain("lg:hidden");
    expect(mobileBar?.className).not.toContain("fixed");
  });
});
