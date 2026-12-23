/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import CoursesPage from "./page";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/hooks/useConfirm", () => ({ useConfirm: () => jest.fn() }));
jest.mock("@/lib/hooks/useToast", () => ({
  useToast: () => ({ success: jest.fn(), error: jest.fn() }),
}));

it("shows enrolment and student count without a student list", async () => {
  global.fetch = jest.fn((url: string | URL | Request) =>
    Promise.resolve({
      ok: true,
      json: async () =>
        String(url) === "/api/auth/me"
          ? { user: { id: "learner", role: "user" } }
          : {
              courses: [
                {
                  _id: "course",
                  title: "Algebra",
                  description: "Linear equations",
                  instructor: { _id: "teacher", name: "Teacher" },
                  enrolledCount: 3,
                  isEnrolled: true,
                  isPublished: true,
                },
                {
                  _id: "other",
                  title: "Geometry",
                  description: "Shapes",
                  instructor: null,
                  enrolledCount: 0,
                  isEnrolled: false,
                  isPublished: true,
                },
              ],
            },
    } as Response)
  ) as typeof fetch;

  render(<CoursesPage />);

  expect(await screen.findByText("Algebra")).toBeInTheDocument();
  expect(screen.getByText("3 students")).toBeInTheDocument();
  expect(screen.getAllByText("Enrolled")).toHaveLength(2);
  expect(screen.getByText("By Deleted user")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Enrolled" }));
  expect(screen.getByText("Algebra")).toBeInTheDocument();
  expect(screen.queryByText("Geometry")).not.toBeInTheDocument();
});
