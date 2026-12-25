/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import AssignmentsPage from "./page";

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

const params = { id: "course-1" } as unknown as Promise<{ id: string }>;

const jsonRes = (data: unknown, status = 200) =>
  Promise.resolve({
    ok: status < 400,
    status,
    json: async () => data,
  } as Response);

describe("AssignmentsPage empty quiz labeling", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("labels empty quizzes 'No questions yet' for editors and does not promise a question editor", async () => {
    global.fetch = jest.fn((url: string | URL | Request) => {
      const u = String(url);
      if (u === "/api/auth/me") return jsonRes({ user: { id: "inst-1", role: "user" } });
      if (u === "/api/courses/course-1") {
        return jsonRes({
          course: { _id: "course-1", instructor: { _id: "inst-1" }, owner: "inst-1" },
          permissions: { canEdit: true },
        });
      }
      if (u.startsWith("/api/courses/course-1/assignments?")) {
        return jsonRes({
          assignments: [
            {
              _id: "q-empty",
              title: "Module 1 Check",
              description: "Quick check",
              dueDate: "2030-01-01T00:00:00.000Z",
              points: 100,
              isPublished: false,
              assignmentType: "quiz",
              questions: [],
            },
            {
              _id: "q-ready",
              title: "Module 2 Check",
              description: "Ready check",
              dueDate: "2030-01-02T00:00:00.000Z",
              points: 100,
              isPublished: true,
              assignmentType: "quiz",
              questions: [
                { id: "1", question: "2+2?", options: ["3", "4"], correctAnswer: 1, points: 10 },
              ],
            },
          ],
          pagination: { page: 1, limit: 20, total: 2, pages: 1 },
        });
      }
      throw new Error(`Unexpected fetch ${u}`);
    }) as jest.Mock;

    render(<AssignmentsPage params={params} />);

    expect(await screen.findByText("Module 1 Check")).toBeInTheDocument();
    expect(screen.getAllByText("No questions yet")).toHaveLength(1);

    // Creating a quiz does not promise a question editor
    fireEvent.click(screen.getByRole("button", { name: "New Assignment" }));
    fireEvent.change(screen.getByDisplayValue("Standard Assignment"), {
      target: { value: "quiz" },
    });
    expect(
      screen.queryByText(/edit the assignment to add quiz questions/i)
    ).not.toBeInTheDocument();
  });
});
