/** @jest-environment jsdom */
import { Suspense } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import AssignmentDetailPage from "./page";

// Stable like the real router, which the page lists as an effect dependency
const mockRouter = { push: jest.fn() };
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
}));

jest.mock("@/lib/hooks/useToast", () => ({
  useToast: () => ({
    success: mockToastSuccess,
    error: mockToastError,
    info: jest.fn(),
  }),
}));

jest.mock("@/components/project", () => ({
  FileUploader: ({
    onUploadingChange,
  }: {
    onUploadingChange: (uploading: boolean) => void;
  }) => (
    <>
      <button onClick={() => onUploadingChange(true)}>start upload</button>
      <button onClick={() => onUploadingChange(false)}>end upload</button>
    </>
  ),
  FileList: () => null,
  InstructionsViewer: () => null,
}));

describe("Assignment page submit payload", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllMocks();
  });

  async function submit(
    assignment: Record<string, unknown>,
    submission: Record<string, unknown> | null,
    buttonName: string,
    url?: string
  ) {
    const fetchMock = jest.fn(async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () =>
        init?.method === "POST"
          ? { submission: { _id: "s1", status: "submitted" } }
          : {
              assignment: {
                _id: "a1",
                title: "Work",
                description: "",
                dueDate: "2030-01-01",
                points: 10,
                isPublished: true,
                ...assignment,
              },
              submission,
              permissions: { canEdit: false, canSubmit: true, canGrade: false },
            },
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await act(async () => {
      render(
        <Suspense fallback={null}>
          <AssignmentDetailPage
            params={Promise.resolve({ id: "c1", assignmentId: "a1" })}
          />
        </Suspense>
      );
    });
    if (url) {
      fireEvent.change(screen.getByPlaceholderText("https://..."), {
        target: { value: url },
      });
    }
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: buttonName }));
    });

    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    return JSON.parse(post![1]!.body as string);
  }

  it("submits a project's first upload without an empty url", async () => {
    const body = await submit(
      { assignmentType: "project", submissionType: "file" },
      { _id: "s1", status: "draft", files: [{ id: "f1" }] },
      "Submit Project"
    );

    expect(body).toEqual({ status: "submitted" });
  });

  it("blocks submitting a project while its files are uploading", async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        assignment: {
          _id: "a1",
          title: "Work",
          description: "",
          dueDate: "2030-01-01",
          points: 10,
          isPublished: true,
          assignmentType: "project",
        },
        submission: { _id: "s1", status: "draft", files: [{ id: "f1" }] },
        permissions: { canEdit: false, canSubmit: true, canGrade: false },
      }),
    })) as unknown as typeof fetch;
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <AssignmentDetailPage
            params={Promise.resolve({ id: "c1", assignmentId: "a1" })}
          />
        </Suspense>
      );
    });

    fireEvent.click(screen.getByText("start upload"));
    expect(screen.getByRole("button", { name: "Uploading files..." })).toBeDisabled();
    fireEvent.click(screen.getByText("end upload"));
    expect(screen.getByRole("button", { name: "Submit Project" })).toBeEnabled();
  });

  it("omits the url from a text answer", async () => {
    const body = await submit({ submissionType: "text" }, null, "Submit");

    expect(body).toEqual({ status: "submitted", content: "" });
  });

  it("still sends an empty url for a URL assignment so the API rejects it", async () => {
    const body = await submit({ submissionType: "url" }, null, "Submit");

    expect(body).toEqual({ status: "submitted", content: "", url: "" });
  });

  it("gives a file assignment the URL field it asks for, and submits it", async () => {
    const body = await submit(
      { submissionType: "file" },
      null,
      "Submit",
      "https://example.com/work.zip"
    );

    expect(body).toEqual({
      status: "submitted",
      content: "",
      url: "https://example.com/work.zip",
    });
  });

  it("labels an empty quiz 'No questions yet' and does not offer Publish for editors", async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        assignment: {
          _id: "a-empty-quiz",
          title: "Module 1 Quiz",
          description: "Check understanding",
          dueDate: "2030-01-01",
          points: 100,
          isPublished: false,
          assignmentType: "quiz",
          questions: [],
        },
        submission: null,
        permissions: { canEdit: true, canSubmit: false, canGrade: true },
      }),
    })) as unknown as typeof fetch;

    await act(async () => {
      render(
        <Suspense fallback={null}>
          <AssignmentDetailPage
            params={Promise.resolve({ id: "c1", assignmentId: "a-empty-quiz" })}
          />
        </Suspense>
      );
    });

    expect(screen.getByText("No questions yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
  });

  it("still offers Unpublish for an empty quiz stored as published", async () => {
    const fetchMock = jest.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return {
          ok: true,
          json: async () => ({
            assignment: {
              _id: "a-empty-pub",
              title: "Legacy Published Quiz",
              description: "Stored as published",
              dueDate: "2030-01-01",
              points: 100,
              isPublished: false,
              assignmentType: "quiz",
              questions: [],
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          assignment: {
            _id: "a-empty-pub",
            title: "Legacy Published Quiz",
            description: "Stored as published",
            dueDate: "2030-01-01",
            points: 100,
            isPublished: true,
            assignmentType: "quiz",
            questions: [],
          },
          submission: null,
          permissions: { canEdit: true, canSubmit: false, canGrade: true },
        }),
      };
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await act(async () => {
      render(
        <Suspense fallback={null}>
          <AssignmentDetailPage
            params={Promise.resolve({ id: "c1", assignmentId: "a-empty-pub" })}
          />
        </Suspense>
      );
    });

    expect(screen.getByText("No questions yet")).toBeInTheDocument();
    const unpublishButton = screen.getByRole("button", { name: "Unpublish" });
    await act(async () => {
      fireEvent.click(unpublishButton);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/courses/c1/assignments/a-empty-pub",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ isPublished: false }),
      })
    );
    expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
  });

  it("shows the server error in a toast when publishing or unpublishing fails", async () => {
    let isPublished = false;
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return {
          ok: false,
          status: 400,
          json: async () => ({
            error: isPublished
              ? "Cannot unpublish right now"
              : "Add at least one question before publishing this quiz",
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          assignment: {
            _id: "a-pub",
            title: "Essay",
            description: "Write an essay",
            dueDate: "2030-01-01",
            points: 50,
            isPublished,
            assignmentType: "standard",
          },
          submission: null,
          permissions: { canEdit: true, canSubmit: false, canGrade: true },
        }),
      };
    }) as unknown as typeof fetch;

    let unmount!: () => void;
    await act(async () => {
      ({ unmount } = render(
        <Suspense fallback={null}>
          <AssignmentDetailPage
            params={Promise.resolve({ id: "c1", assignmentId: "a-pub" })}
          />
        </Suspense>
      ));
    });

    const publishButton = screen.getByRole("button", { name: "Publish" });
    await act(async () => {
      fireEvent.click(publishButton);
    });
    expect(mockToastError).toHaveBeenCalledWith(
      "Add at least one question before publishing this quiz"
    );

    unmount();
    isPublished = true;
    mockToastError.mockClear();

    await act(async () => {
      render(
        <Suspense fallback={null}>
          <AssignmentDetailPage
            params={Promise.resolve({ id: "c1", assignmentId: "a-pub" })}
          />
        </Suspense>
      );
    });

    const unpublishButton = screen.getByRole("button", { name: "Unpublish" });
    await act(async () => {
      fireEvent.click(unpublishButton);
    });
    expect(mockToastError).toHaveBeenCalledWith("Cannot unpublish right now");
  });
});
