/**
 * @jest-environment jsdom
 */

import React from "react";
import { render, screen } from "@testing-library/react";
import AssignmentsPage from "./page";
import AssignmentDetailPage from "./[assignmentId]/page";
import StudentGradesPage from "../grades/page";
import QuizPage from "./[assignmentId]/quiz/page";
import ShareDialog from "@/components/course/ShareDialog";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => "/courses/course-1/assignments",
}));

jest.mock("@/components/tutor/FloatingTutor", () => ({
  useQuizTutorVisibility: jest.fn(),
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

const jsonRes = (data: unknown, status = 200) =>
  Promise.resolve({
    ok: status < 400,
    status,
    json: async () => data,
  } as Response);

beforeEach(() => {
  jest.clearAllMocks();
});

describe("Assignment & grades enrollment notices", () => {
  it("shows an enrollment prompt with a link to the course page on the assignments list for non-enrolled users", async () => {
    global.fetch = jest.fn((url: string | URL | Request) => {
      const u = String(url);
      if (u === "/api/auth/me") return jsonRes({ user: { id: "u1", role: "user" } });
      if (u.startsWith("/api/courses/course-1/assignments?")) return jsonRes({ error: "Forbidden" }, 403);
      if (u === "/api/courses/course-1") {
        return jsonRes({
          course: { _id: "course-1", instructor: "inst-1" },
          permissions: { canEdit: false, canEnroll: true, isEnrolled: false, isInstructor: false },
        });
      }
      throw new Error(`Unexpected fetch ${u}`);
    }) as jest.Mock;

    render(
      <AssignmentsPage params={{ id: "course-1" } as unknown as Promise<{ id: string }>} />
    );

    expect(await screen.findByText("Enrollment required")).toBeInTheDocument();
    expect(screen.getByText(/Enroll in this course to view assignments/i)).toBeInTheDocument();
    const link = screen.getByRole("link", { name: /Go to course page to enroll/i });
    expect(link).toHaveAttribute("href", "/courses/course-1/overview");
  });

  it("shows course-not-found (not an enroll prompt) on assignments list for restricted or moderation-removed courses", async () => {
    global.fetch = jest.fn((url: string | URL | Request) => {
      const u = String(url);
      if (u === "/api/auth/me") return jsonRes({ user: { id: "u1", role: "user" } });
      if (u.startsWith("/api/courses/course-1/assignments?")) return jsonRes({ error: "Forbidden" }, 403);
      if (u === "/api/courses/course-1") return jsonRes({ error: "Course not found" }, 404);
      throw new Error(`Unexpected fetch ${u}`);
    }) as jest.Mock;

    render(
      <AssignmentsPage params={{ id: "course-1" } as unknown as Promise<{ id: string }>} />
    );

    expect(await screen.findByText("Course not found")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /enroll/i })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Back to Explore/i })).toHaveAttribute("href", "/explore");
  });

  it("shows an enrollment prompt with a link to the course page on the assignment detail page for non-enrolled users", async () => {
    global.fetch = jest.fn((url: string | URL | Request) => {
      const u = String(url);
      if (u === "/api/courses/course-1/assignments/assign-1") return jsonRes({ error: "Forbidden" }, 403);
      if (u === "/api/courses/course-1") {
        return jsonRes({
          course: { _id: "course-1", instructor: "inst-1" },
          permissions: { canEdit: false, canEnroll: true, isEnrolled: false, isInstructor: false },
        });
      }
      throw new Error(`Unexpected fetch ${u}`);
    }) as jest.Mock;

    render(
      <AssignmentDetailPage
        params={
          { id: "course-1", assignmentId: "assign-1" } as unknown as Promise<{
            id: string;
            assignmentId: string;
          }>
        }
      />
    );

    expect(await screen.findByText("Enrollment required")).toBeInTheDocument();
    expect(screen.getByText(/Enroll in this course to view this assignment/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Go to course page to enroll/i })).toHaveAttribute(
      "href",
      "/courses/course-1/overview"
    );
  });

  it("shows course-not-found on the assignment detail page for a restricted or moderation-removed course", async () => {
    global.fetch = jest.fn((url: string | URL | Request) => {
      const u = String(url);
      if (u === "/api/courses/course-1/assignments/assign-1") return jsonRes({ error: "Forbidden" }, 403);
      if (u === "/api/courses/course-1") return jsonRes({ error: "Course not found" }, 404);
      throw new Error(`Unexpected fetch ${u}`);
    }) as jest.Mock;

    render(
      <AssignmentDetailPage
        params={
          { id: "course-1", assignmentId: "assign-1" } as unknown as Promise<{
            id: string;
            assignmentId: string;
          }>
        }
      />
    );

    expect(await screen.findByText("Course not found")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /enroll/i })).not.toBeInTheDocument();
  });

  it("shows an enrollment prompt on the grades page for non-enrolled users", async () => {
    global.fetch = jest.fn((url: string | URL | Request) => {
      const u = String(url);
      if (u === "/api/courses/course-1/grades") return jsonRes({ error: "Forbidden" }, 403);
      if (u === "/api/courses/course-1") {
        return jsonRes({
          course: { _id: "course-1", instructor: "inst-1" },
          permissions: { canEdit: false, canEnroll: true, isEnrolled: false, isInstructor: false },
        });
      }
      throw new Error(`Unexpected fetch ${u}`);
    }) as jest.Mock;

    render(
      <StudentGradesPage params={{ id: "course-1" } as unknown as Promise<{ id: string }>} />
    );

    expect(await screen.findByText("Enrollment required")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Go to course page to enroll/i })).toHaveAttribute(
      "href",
      "/courses/course-1/overview"
    );
  });

  it("shows an enrollment prompt on the quiz page for non-enrolled users", async () => {
    global.fetch = jest.fn((url: string | URL | Request) => {
      const u = String(url);
      if (u === "/api/courses/course-1/assignments/assign-1/quiz") return jsonRes({ error: "Forbidden" }, 403);
      if (u === "/api/courses/course-1") return jsonRes({ permissions: { canEnroll: true } });
      throw new Error(`Unexpected fetch ${u}`);
    }) as jest.Mock;

    render(
      <QuizPage
        params={
          { id: "course-1", assignmentId: "assign-1" } as unknown as Promise<{
            id: string;
            assignmentId: string;
          }>
        }
      />
    );

    expect(await screen.findByText("Enrollment required")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Go to course page to enroll/i })).toHaveAttribute(
      "href",
      "/courses/course-1/overview"
    );
  });

  it("reports a load failure, not a missing course, when the course check errors", async () => {
    global.fetch = jest.fn((url: string | URL | Request) =>
      String(url) === "/api/courses/course-1"
        ? jsonRes({ error: "Internal server error" }, 500)
        : jsonRes({ error: "Forbidden" }, 403)
    ) as jest.Mock;

    render(
      <StudentGradesPage params={{ id: "course-1" } as unknown as Promise<{ id: string }>} />
    );

    expect(await screen.findByText("Unable to load your grades")).toBeInTheDocument();
    expect(screen.queryByText("Course not found")).not.toBeInTheDocument();
  });
});

describe("ShareDialog view-only wording", () => {
  it("describes sharing as view-only access to published course content", async () => {
    global.fetch = jest.fn(() =>
      jsonRes({ sharedWith: [], maxShares: 5 })
    ) as jest.Mock;

    render(
      <ShareDialog
        courseId="course-1"
        courseTitle="Demo Course"
        currentAccessLevel="restricted"
        open={true}
        onClose={jest.fn()}
      />
    );

    expect(await screen.findByText(/view-only access to published course content/i)).toBeInTheDocument();
    expect(screen.getByText(/Only people added below can view/i)).toBeInTheDocument();
  });
});
