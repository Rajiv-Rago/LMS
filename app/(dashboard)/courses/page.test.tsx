/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import CoursesPage from "./page";

const mockConfirm = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/hooks/useConfirm", () => ({
  useConfirm: () => mockConfirm,
}));
jest.mock("@/lib/hooks/useToast", () => ({
  useToast: () => ({ success: mockToastSuccess, error: mockToastError }),
}));

beforeEach(() => {
  jest.clearAllMocks();
});

it("shows enrolment and student count without a student list", async () => {
  global.fetch = jest.fn((url: string | URL | Request) =>
    Promise.resolve({
      ok: true,
      json: async () => {
        const href = String(url);
        if (href === "/api/auth/me") {
          return { user: { id: "learner", role: "user" } };
        }
        if (href.startsWith("/api/courses/trash")) {
          return { courses: [], autoPurgeEnabled: false, retentionDays: 30 };
        }
        return {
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
        };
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

it("shows Trash with restore and omits purge date/timeframe when automatic purging is disabled", async () => {
  mockConfirm.mockResolvedValue(false);

  const trashCourses = [
    {
      _id: "trashed-1",
      title: "Archived Physics",
      deletedAt: "2026-06-01T00:00:00.000Z",
    },
  ];
  let restored = false;

  global.fetch = jest.fn((url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const method = init?.method ?? "GET";

    if (href === "/api/auth/me") {
      return Promise.resolve({
        ok: true,
        json: async () => ({ user: { id: "owner-1", role: "user" } }),
      } as Response);
    }
    if (href.startsWith("/api/courses/trash") && method === "PATCH") {
      restored = true;
      return Promise.resolve({
        ok: true,
        json: async () => ({ message: "Course restored" }),
      } as Response);
    }
    if (href.startsWith("/api/courses/trash")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          courses: restored ? [] : trashCourses,
          autoPurgeEnabled: false,
          retentionDays: 30,
        }),
      } as Response);
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        courses: [
          {
            _id: "owned-1",
            title: "My Course",
            description: "Editable course",
            instructor: { _id: "owner-1", name: "Owner" },
            enrolledCount: 1,
            isEnrolled: false,
            isPublished: true,
            owner: "owner-1",
          },
          ...(restored
            ? [
                {
                  _id: "trashed-1",
                  title: "Archived Physics",
                  description: "Restored course",
                  instructor: { _id: "owner-1", name: "Owner" },
                  enrolledCount: 0,
                  isEnrolled: false,
                  isPublished: false,
                  owner: "owner-1",
                },
              ]
            : []),
        ],
      }),
    } as Response);
  }) as typeof fetch;

  render(<CoursesPage />);

  expect(await screen.findByText("My Course")).toBeInTheDocument();

  // Delete confirmation accurately describes moving to Trash, never says "cannot be undone" or a purge timeframe
  fireEvent.click(screen.getByRole("button", { name: "Course actions" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));

  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
  const confirmArg = mockConfirm.mock.calls[0][0];
  expect(confirmArg.message).toMatch(/Trash/i);
  expect(confirmArg.message).not.toMatch(/cannot be undone/i);
  expect(confirmArg.message).not.toMatch(/30 days|permanently deleted/i);

  // Open Trash section
  fireEvent.click(screen.getByRole("button", { name: /Trash \(1\)/i }));
  expect(await screen.findByText("Archived Physics")).toBeInTheDocument();
  expect(screen.queryByText(/Deletes permanently after/i)).not.toBeInTheDocument();

  // Restore from Trash
  fireEvent.click(screen.getByRole("button", { name: "Restore" }));
  await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("Course restored"));
  expect(await screen.findByText("Trash is empty.")).toBeInTheDocument();
  expect(await screen.findByText("Archived Physics")).toBeInTheDocument();
});

it("shows purge date in Trash and retention days in delete confirmation only when automatic purging is enabled", async () => {
  mockConfirm.mockResolvedValue(false);

  global.fetch = jest.fn((url: string | URL | Request) => {
    const href = String(url);
    if (href === "/api/auth/me") {
      return Promise.resolve({
        ok: true,
        json: async () => ({ user: { id: "owner-1", role: "user" } }),
      } as Response);
    }
    if (href.startsWith("/api/courses/trash")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          courses: [
            {
              _id: "trashed-2",
              title: "Expiring Course",
              deletedAt: "2026-06-01T00:00:00.000Z",
              purgeAt: "2026-06-15T00:00:00.000Z",
            },
          ],
          autoPurgeEnabled: true,
          retentionDays: 14,
        }),
      } as Response);
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        courses: [
          {
            _id: "owned-1",
            title: "Active Course",
            description: "Editable",
            instructor: { _id: "owner-1", name: "Owner" },
            enrolledCount: 0,
            isEnrolled: false,
            isPublished: true,
            owner: "owner-1",
          },
        ],
      }),
    } as Response);
  }) as typeof fetch;

  render(<CoursesPage />);

  expect(await screen.findByText("Active Course")).toBeInTheDocument();

  // Delete confirmation mentions retention days when auto-purge is enabled
  fireEvent.click(screen.getByRole("button", { name: "Course actions" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));

  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
  const confirmArg = mockConfirm.mock.calls[0][0];
  expect(confirmArg.message).toMatch(/14 days/i);
  expect(confirmArg.message).not.toMatch(/cannot be undone/i);

  // Trash item displays purge date when auto-purge is enabled
  fireEvent.click(screen.getByRole("button", { name: /Trash \(1\)/i }));
  expect(await screen.findByText("Expiring Course")).toBeInTheDocument();
  expect(screen.getByText(/Deletes permanently after/i)).toBeInTheDocument();
});
