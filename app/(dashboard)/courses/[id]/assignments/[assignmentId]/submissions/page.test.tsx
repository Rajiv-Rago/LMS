/** @jest-environment jsdom */
import { Suspense } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SubmissionsPage from "./page";

const pushMock = jest.fn();

// Stable like the real router, which the page lists as an effect dependency
const mockRouter = { push: (...args: unknown[]) => pushMock(...args) };

jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
}));

jest.mock("@/lib/hooks/useConfirm", () => ({
  useConfirm: () => jest.fn().mockResolvedValue(true),
}));

describe("Assignment Submissions Grading Page", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    pushMock.mockReset();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  async function renderPage(
    assignment: Record<string, unknown>,
    submissions: Array<Record<string, unknown>>,
    patchResponse?: Record<string, unknown>
  ) {
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PATCH") {
        return {
          ok: true,
          json: async () => ({
            submission: patchResponse ?? {
              _id: "sub-1",
              student: "student-1",
              status: "graded",
              grade: 90,
            },
          }),
        } as Response;
      }
      if (url.includes("/submissions?")) {
        return {
          ok: true,
          json: async () => ({ submissions }),
        } as Response;
      }
      return {
        ok: true,
        json: async () => ({ assignment }),
      } as Response;
    }) as typeof fetch;

    const params = Promise.resolve({ id: "course-1", assignmentId: "assign-1" });
    await act(async () => {
      render(
        <Suspense fallback={<div>Loading...</div>}>
          <SubmissionsPage params={params} />
        </Suspense>
      );
    });
  }

  it("lists and links project submission files for download without delete controls", async () => {
    await renderPage(
      {
        _id: "assign-1",
        title: "Capstone Project",
        points: 100,
        assignmentType: "project",
      },
      [
        {
          _id: "sub-1",
          student: { _id: "u1", name: "Alice", email: "alice@example.com" },
          status: "submitted",
          submittedAt: "2026-02-01T12:00:00.000Z",
          files: [
            {
              id: "f1",
              filename: "uuid-1.pdf",
              originalName: "report.pdf",
              url: "/api/files/submissions/507f1f77bcf86cd799439011/uuid-1.pdf",
              mimeType: "application/pdf",
              size: 2048,
              uploadedAt: "2026-02-01T11:55:00.000Z",
            },
          ],
        },
      ]
    );

    await waitFor(() => {
      expect(screen.getByText("Submissions for Capstone Project")).toBeInTheDocument();
    });

    expect(screen.getByText("1 file")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Alice"));

    const fileLink = screen.getByRole("link", { name: "report.pdf" });
    expect(fileLink).toHaveAttribute(
      "href",
      "/api/files/submissions/507f1f77bcf86cd799439011/uuid-1.pdf"
    );
    expect(fileLink).toHaveAttribute("download", "report.pdf");
    expect(fileLink).not.toHaveAttribute("target");
    expect(screen.queryByRole("button", { name: /delete/i })).not.toBeInTheDocument();
  });

  it("handles project submissions with no files cleanly", async () => {
    await renderPage(
      {
        _id: "assign-1",
        title: "Empty Project",
        points: 50,
        assignmentType: "project",
      },
      [
        {
          _id: "sub-empty",
          student: { _id: "u2", name: "Bob", email: "bob@example.com" },
          status: "submitted",
          files: [],
        },
      ]
    );

    await waitFor(() => {
      expect(screen.getByText("Bob")).toBeInTheDocument();
    });
    expect(screen.getByText("No files")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Bob"));
    expect(screen.getByText("No files submitted")).toBeInTheDocument();
  });

  it("handles deleted students and still lists and downloads their files and allows grading", async () => {
    await renderPage(
      {
        _id: "assign-1",
        title: "Project Alpha",
        points: 100,
        assignmentType: "project",
      },
      [
        {
          _id: "sub-deleted",
          student: null,
          status: "submitted",
          submittedAt: "2026-02-02T10:00:00.000Z",
          files: [
            {
              id: "f-del",
              filename: "uuid-del.txt",
              originalName: "final-notes.txt",
              url: "/api/files/submissions/507f1f77bcf86cd799439012/uuid-del.txt",
              mimeType: "text/plain",
              size: 64,
              uploadedAt: "2026-02-02T09:59:00.000Z",
            },
          ],
        },
      ],
      {
        _id: "sub-deleted",
        student: "deleted-user-id",
        status: "graded",
        grade: 88,
      }
    );

    await waitFor(() => {
      expect(screen.getByText("Deleted user")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText("Deleted user"));
    expect(screen.getByText("Deleted user's Submission")).toBeInTheDocument();

    const fileLink = screen.getByRole("link", { name: "final-notes.txt" });
    expect(fileLink).toHaveAttribute(
      "href",
      "/api/files/submissions/507f1f77bcf86cd799439012/uuid-del.txt"
    );
    expect(fileLink).toHaveAttribute("download", "final-notes.txt");

    // Grade the deleted student's submission
    const gradeInput = screen.getByRole("spinbutton");
    fireEvent.change(gradeInput, { target: { value: "88" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Grade" }));

    await waitFor(() => {
      expect(screen.getByText("88/100")).toBeInTheDocument();
    });
    expect(screen.getByText("Deleted user")).toBeInTheDocument();
  });

  it("preserves populated student name after grading", async () => {
    await renderPage(
      {
        _id: "assign-1",
        title: "Essay",
        points: 100,
        assignmentType: "standard",
      },
      [
        {
          _id: "sub-1",
          student: { _id: "u1", name: "Clara", email: "clara@example.com" },
          status: "submitted",
          content: "My essay body",
        },
      ],
      {
        _id: "sub-1",
        student: "u1",
        status: "graded",
        grade: 95,
      }
    );

    await waitFor(() => {
      expect(screen.getByText("Clara")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText("Clara"));
    expect(screen.getByText("My essay body")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "95" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Grade" }));

    await waitFor(() => {
      expect(screen.getByText("95/100")).toBeInTheDocument();
    });
    expect(screen.getByText("Clara")).toBeInTheDocument();
  });
});
