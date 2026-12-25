/**
 * @jest-environment jsdom
 */

import React from "react";
import { TextDecoder } from "node:util";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import LessonDetailPage from "./page";

const mockPush = jest.fn();
const mockRouter = { push: mockPush };
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const mockToastInfo = jest.fn();
const mockToast = {
  success: mockToastSuccess,
  error: mockToastError,
  info: mockToastInfo,
};

jest.mock("next/navigation", () => ({
  usePathname: () => "/courses/course-1/modules/module-1/lessons/lesson-1",
  useRouter: () => mockRouter,
}));

jest.mock("react", () => {
  const actual = jest.requireActual("react");
  return {
    ...actual,
    use: (value: unknown) => value,
  };
});

jest.mock("@/lib/hooks/useToast", () => ({
  useToast: () => mockToast,
}));

jest.mock("@/components/ui/MarkdownContent", () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));

jest.mock("@/components/lesson/YouTubeVideoPicker", () => ({
  __esModule: true,
  default: ({ onSelect }: { onSelect: (video: unknown) => void }) => <button onClick={() => onSelect({ videoId: "video", title: "Video lesson", channelName: "Channel", channelId: "channel", thumbnailUrl: "https://example.com/image", duration: "PT5M" })}>Select video</button>,
}));

beforeEach(() => {
  global.TextDecoder = TextDecoder as typeof global.TextDecoder;
  jest.clearAllMocks();
  let lessonFetches = 0;

  global.fetch = jest.fn((url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();

    if (urlString === "/api/courses/course-1/modules/module-1/lessons/lesson-1") {
      lessonFetches += 1;
      const lesson =
        lessonFetches === 1
          ? {
              _id: "lesson-1",
              title: "Limits",
              contentType: "text",
              content: "",
              isPublished: true,
              generationStatus: "skeleton",
              lessonOutline: "Explain limits",
            }
          : {
              _id: "lesson-1",
              title: "Limits",
              contentType: "text",
              content: "Generated body",
              isPublished: true,
              generationStatus: "completed",
              lessonOutline: "Explain limits",
            };

      return Promise.resolve({
        ok: true,
        json: async () => ({
          lesson,
          permissions: { canEdit: true, isSharedWith: false },
          isOwnedCourse: true,
        }),
      } as Response);
    }

    if (urlString === "/api/courses/course-1/modules") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          modules: [
            {
              _id: "module-1",
              title: "Module 1",
              lessons: [{ _id: "lesson-1", title: "Limits" }],
            },
          ],
        }),
      } as Response);
    }

    if (urlString === "/api/ai/credits") {
      return Promise.resolve({
        ok: true,
        json: async () => ({ remaining: 10 }),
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
          continueLesson: { moduleId: "module-1", lessonId: "lesson-1", title: "Limits" },
          lastVisitedAt: null,
        }),
      } as Response);
    }

    if (urlString.endsWith("/progress") && init?.method === "PATCH") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          lessonId: "lesson-1",
          done: false,
          completedAt: null,
          progress: {
            completedLessonIds: [],
            completedCount: 0,
            totalCount: 1,
            percent: 0,
            isComplete: false,
            continueLesson: { moduleId: "module-1", lessonId: "lesson-1", title: "Limits" },
            lastVisitedAt: "2026-12-26T00:00:00.000Z",
          },
        }),
      } as Response);
    }

    if (
      urlString === "/api/courses/ai/course-1/lessons/lesson-1/generate" &&
      init?.method === "POST"
    ) {
      return Promise.resolve({
        ok: true, status: 200, headers: { get: () => "9" },
        body: { getReader: () => ({ read: async () => ({ done: true }) }) },
      } as unknown as Response);
    }

    throw new Error(`Unexpected fetch ${urlString}`);
  }) as jest.Mock;
});

describe("LessonDetailPage", () => {
  it("refreshes the lesson when a successful generation stream closes without a done event", async () => {
    render(
      <LessonDetailPage
        params={{
          id: "course-1",
          moduleId: "module-1",
          lessonId: "lesson-1",
        } as unknown as Promise<{ id: string; moduleId: string; lessonId: string }>}
      />
    );

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/courses/ai/course-1/lessons/lesson-1/generate",
        expect.objectContaining({ method: "POST" })
      );
    });

    expect(await screen.findByText("Generated body")).toBeInTheDocument();
  });
});

describe("lesson actions and resource refresh", () => {
  const params = { id: "course-1", moduleId: "module-1", lessonId: "lesson-1" } as unknown as Promise<{ id: string; moduleId: string; lessonId: string }>;
  let currentLesson: Record<string, unknown>;
  let permissions: { canEdit: boolean; isSharedWith: boolean };
  let resourceFailure: boolean;
  const jsonResponse = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data, headers: { get: () => null } });
  beforeEach(() => {
    global.TextDecoder = TextDecoder as typeof global.TextDecoder;
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
    currentLesson = { _id: "lesson-1", title: "Limits", contentType: "text", content: "Original body", isPublished: true, generationStatus: "completed", sources: [{ title: "Citation", url: "https://example.com/citation" }], learningResources: [{ title: "Practice", url: "https://example.com/practice", description: "Practice limits.", type: "exercise", requiresSignup: false }] };
    permissions = { canEdit: true, isSharedWith: false };
    resourceFailure = false;
    global.fetch = jest.fn(async (url, init) => {
      if (url === "/api/ai/credits") return jsonResponse({ remaining: 10 });
      if (url === "/api/courses/course-1/modules") return jsonResponse({ modules: [] });
      if (url === "/api/courses/course-1/progress") {
        return jsonResponse({
          completedLessonIds: [],
          completedCount: 0,
          totalCount: 1,
          percent: 0,
          isComplete: false,
          continueLesson: { moduleId: "module-1", lessonId: "lesson-1", title: "Limits" },
          lastVisitedAt: null,
        });
      }
      if (String(url).endsWith("/progress") && init?.method === "PATCH") {
        return jsonResponse({
          lessonId: "lesson-1",
          done: false,
          completedAt: null,
          progress: {
            completedLessonIds: [],
            completedCount: 0,
            totalCount: 1,
            percent: 0,
            isComplete: false,
            continueLesson: { moduleId: "module-1", lessonId: "lesson-1", title: "Limits" },
            lastVisitedAt: "2026-12-26T00:00:00.000Z",
          },
        });
      }
      if (String(url).endsWith("/generate")) {
        currentLesson = { ...currentLesson, content: "Updated body" };
        let delivered = false;
        return { ...jsonResponse({}), headers: { get: () => "9" }, body: { getReader: () => ({ read: async () => {
          if (delivered) return { done: true };
          delivered = true;
          return { done: false, value: new Uint8Array(Buffer.from('event: done\ndata: {}\n\n')) };
        } }) } };
      }
      if (String(url).endsWith("/revert")) {
        currentLesson = { ...currentLesson, content: "Original body" };
        return jsonResponse({});
      }
      if (String(url).endsWith("/resources")) return jsonResponse(resourceFailure ? { error: "Search unavailable" } : { learningResources: [] }, resourceFailure ? 503 : 200);
      if (init?.method === "PATCH") currentLesson = { ...currentLesson, ...JSON.parse(String(init.body)) };
      return jsonResponse({ lesson: currentLesson, permissions, isOwnedCourse: true });
    }) as jest.Mock;
  });
  it("automatically finds missing recommendations without a click", async () => {
    currentLesson.learningResources = [];
    render(<LessonDetailPage params={params} />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith("/api/courses/ai/course-1/lessons/lesson-1/resources", expect.objectContaining({ method: "POST" })));
    expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).endsWith("/resources"))).toHaveLength(1);
  });
  it("does not automatically refresh saved recommendations", async () => {
    render(<LessonDetailPage params={params} />);
    await screen.findByRole("link", { name: "Practice" });
    expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).endsWith("/resources"))).toHaveLength(0);
  });
  it("hides feedback, editing, undo and resource refresh from shared users and skips automatic resource search", async () => {
    permissions = { canEdit: false, isSharedWith: true };
    currentLesson.learningResources = [];
    render(<LessonDetailPage params={params} />);
    await screen.findByText("Original body");
    expect(screen.queryByRole("button", { name: "Lesson actions" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Refresh resources|Find resources/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).endsWith("/resources"))).toHaveLength(0);
    expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url) === "/api/ai/credits")).toHaveLength(0);
  });
  it("keeps recovery controls available for an empty failed text lesson", async () => {
    currentLesson = { ...currentLesson, content: "", generationStatus: "failed" };
    render(<LessonDetailPage params={params} />);
    const retry = await screen.findByRole("button", { name: "Retry generation" });
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining("/generate"), expect.anything());
    const menu = screen.getByRole("button", { name: "Lesson actions" });
    expect(menu).toBeEnabled();
    fireEvent.click(menu);
    expect(screen.getByRole("menuitem", { name: "Replace with YouTube video" })).toBeInTheDocument();
    fireEvent.click(retry);
    expect(await screen.findByText("Updated body")).toBeInTheDocument();
  });
  it("renders a video even when its text description is empty", async () => {
    currentLesson = { ...currentLesson, contentType: "video", content: "", videoUrl: "https://www.youtube.com/embed/video" };
    const { container } = render(<LessonDetailPage params={params} />);
    await screen.findByRole("button", { name: "Lesson actions" });
    expect(container.querySelector("iframe")).toHaveAttribute("src", "https://www.youtube.com/embed/video");
  });
  it("handles an error event split between network reads and unlocks retry", async () => {
    const defaultFetch = global.fetch as jest.Mock;
    const fallback = defaultFetch.getMockImplementation()!;
    defaultFetch.mockImplementation(async (url, init) => {
      if (!String(url).endsWith("/generate")) return fallback(url, init);
      currentLesson = { ...currentLesson, generationStatus: "failed" };
      const chunks = ['event: error\n', 'data: {"message":"Provider interrupted","isTransient":false}\n\n'];
      return { ...jsonResponse({}), body: { getReader: () => ({ read: async () => {
        const chunk = chunks.shift();
        return chunk ? { done: false, value: new Uint8Array(Buffer.from(chunk)) } : { done: true };
      } }) } };
    });
    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Improve this lesson" }));
    fireEvent.click(screen.getByRole("button", { name: "Too advanced" }));
    fireEvent.click(screen.getByRole("button", { name: /Improve with AI/ }));
    expect(await screen.findByText("Provider interrupted")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Lesson actions" })).toBeEnabled();
  });
  it("places Edit and Delete in the right-aligned menu without publishing controls", async () => {
    render(<LessonDetailPage params={params} />);
    const trigger = await screen.findByRole("button", { name: "Lesson actions" });
    expect(trigger.closest(".relative")?.parentElement?.className).toContain("justify-between");
    expect(screen.queryByRole("button", { name: "Unpublish" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeInTheDocument();
  });
  it("hides the menu for viewers", async () => {
    permissions = { canEdit: false, isSharedWith: false };
    render(<LessonDetailPage params={params} />);
    await screen.findByText("Original body");
    expect(screen.queryByRole("button", { name: "Lesson actions" })).not.toBeInTheDocument();
  });
  it("validates feedback, submits a chip, and keeps Undo", async () => {
    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Improve this lesson" }));
    const textbox = screen.getByRole("textbox", { name: "Lesson feedback" });
    fireEvent.change(textbox, { target: { value: "Short" } });
    fireEvent.click(screen.getByRole("button", { name: /Improve with AI/ }));
    expect(screen.getByText(/at least 10 characters/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Too advanced" }));
    fireEvent.click(screen.getByRole("button", { name: /Improve with AI/ }));
    expect(await screen.findByText("Updated body")).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining("/generate"), expect.objectContaining({ body: JSON.stringify({ feedback: "Too advanced" }) }));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Original body")).toBeInTheDocument();
  });
  it("opens the video picker in a dialog and replaces the lesson", async () => {
    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Replace with YouTube video" }));
    expect(screen.getByRole("dialog", { name: "Replace with YouTube video" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Select video" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining("/lessons/lesson-1"), expect.objectContaining({ method: "PATCH", body: expect.stringContaining('"contentType":"video"') }));
  });
  it("dismisses dialogs and restores focus to the title menu", async () => {
    render(<LessonDetailPage params={params} />);
    const trigger = await screen.findByRole("button", { name: "Lesson actions" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Improve this lesson" }));
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
  it("preserves existing recommendations on refresh failure and offers retry", async () => {
    resourceFailure = true;
    render(<LessonDetailPage params={params} />);
    const refresh = await screen.findByRole("button", { name: /Refresh resources/ });
    await waitFor(() => expect(refresh).toBeEnabled());
    fireEvent.click(refresh);
    expect(await screen.findByRole("alert")).toHaveTextContent("Search unavailable");
    expect(screen.getByRole("link", { name: "Practice" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Refresh resources/ })).toBeEnabled();
  });

  it("shows the server error, keeps typed edits open, and re-enables save on a failed save", async () => {
    const defaultFetch = global.fetch as jest.Mock;
    const fallback = defaultFetch.getMockImplementation()!;
    defaultFetch.mockImplementation(async (url, init) => {
      if (init?.method === "PATCH" && !String(url).endsWith("/progress")) {
        return jsonResponse({ error: "Video URL must be a valid http(s) URL" }, 400);
      }
      return fallback(url, init);
    });

    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    const titleInput = screen.getByDisplayValue("Limits");
    const contentInput = screen.getByDisplayValue("Original body");
    fireEvent.change(titleInput, { target: { value: "Edited Limits" } });
    fireEvent.change(contentInput, { target: { value: "Unsaved draft text" } });

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Video URL must be a valid http(s) URL"
    );
    expect(screen.getByDisplayValue("Edited Limits")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Unsaved draft text")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeEnabled();
  });

  it("shows a fallback error, keeps typed edits open, and re-enables save on a network failure", async () => {
    const defaultFetch = global.fetch as jest.Mock;
    const fallback = defaultFetch.getMockImplementation()!;
    defaultFetch.mockImplementation(async (url, init) => {
      if (init?.method === "PATCH" && !String(url).endsWith("/progress")) {
        throw new TypeError("Failed to fetch");
      }
      return fallback(url, init);
    });

    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    fireEvent.change(screen.getByDisplayValue("Limits"), {
      target: { value: "Offline Title" },
    });
    fireEvent.change(screen.getByDisplayValue("Original body"), {
      target: { value: "Offline draft" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/could not save lesson/i);
    expect(screen.getByDisplayValue("Offline Title")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Offline draft")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeEnabled();
  });

  it("shows a fallback error when the server fails without an error message", async () => {
    const defaultFetch = global.fetch as jest.Mock;
    const fallback = defaultFetch.getMockImplementation()!;
    defaultFetch.mockImplementation(async (url, init) => {
      if (init?.method === "PATCH" && !String(url).endsWith("/progress")) {
        return {
          ok: false,
          status: 500,
          json: async () => {
            throw new SyntaxError("Unexpected token");
          },
          headers: { get: () => null },
        };
      }
      return fallback(url, init);
    });

    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    fireEvent.change(screen.getByDisplayValue("Original body"), {
      target: { value: "Kept content" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Failed to save lesson. Please try again."
    );
    expect(screen.getByDisplayValue("Kept content")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeEnabled();
  });

  it("saves edited lesson changes, keeps cleared links as empty strings, and closes the editor", async () => {
    currentLesson = {
      ...currentLesson,
      contentType: "video",
      videoUrl: "https://www.youtube.com/embed/abc",
    };

    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    fireEvent.change(screen.getByDisplayValue("Limits"), {
      target: { value: "Saved Title" },
    });
    fireEvent.change(screen.getByDisplayValue("https://www.youtube.com/embed/abc"), {
      target: { value: "" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(await screen.findByRole("heading", { name: "Saved Title" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save Changes" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const patchCall = (global.fetch as jest.Mock).mock.calls.find(
      ([url, init]) => !String(url).endsWith("/progress") && init?.method === "PATCH"
    );
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall[1].body))).toEqual(
      expect.objectContaining({
        title: "Saved Title",
        videoUrl: "",
        fileUrl: "",
      })
    );
  });

  it("resets form values from the current lesson when reopening the editor", async () => {
    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Abandoned Title" },
    });
    fireEvent.change(screen.getByLabelText("Content"), {
      target: { value: "Abandoned Content" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    expect(screen.getByLabelText("Title")).toHaveValue("Limits");
    expect(screen.getByLabelText("Content")).toHaveValue("Original body");
  });

  it("clears a save error when Cancel is clicked and the editor is reopened", async () => {
    const defaultFetch = global.fetch as jest.Mock;
    const fallback = defaultFetch.getMockImplementation()!;
    defaultFetch.mockImplementation(async (url, init) => {
      if (init?.method === "PATCH" && !String(url).endsWith("/progress")) {
        return jsonResponse({ error: "Save rejected" }, 400);
      }
      return fallback(url, init);
    });

    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Save rejected");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("disables fields, prevents double submit, and keeps focus on Save after a failure", async () => {
    let resolvePatch!: (value: unknown) => void;
    const defaultFetch = global.fetch as jest.Mock;
    const fallback = defaultFetch.getMockImplementation()!;
    defaultFetch.mockImplementation((url, init) => {
      if (init?.method === "PATCH" && !String(url).endsWith("/progress")) {
        return new Promise((resolve) => {
          resolvePatch = resolve;
        });
      }
      return fallback(url, init);
    });

    render(<LessonDetailPage params={params} />);
    fireEvent.click(await screen.findByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    const titleInput = screen.getByLabelText("Title");
    const contentInput = screen.getByLabelText("Content");
    const contentTypeSelect = screen.getByLabelText("Content Type");
    const aiContextInput = screen.getByLabelText("AI Context (for AI Tutor)");
    const saveButton = screen.getByRole("button", { name: "Save Changes" });

    saveButton.focus();
    expect(saveButton).toHaveFocus();

    // Rapid double click should only send one PATCH
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(saveButton).toHaveTextContent("Saving...");
    });
    expect(saveButton).toHaveAttribute("aria-disabled", "true");
    expect(titleInput).toBeDisabled();
    expect(contentInput).toBeDisabled();
    expect(contentTypeSelect).toBeDisabled();
    expect(aiContextInput).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    // Clicking again while in flight still sends only one PATCH
    fireEvent.click(saveButton);
    const patchCalls = defaultFetch.mock.calls.filter(
      ([url, init]) => !String(url).endsWith("/progress") && init?.method === "PATCH"
    );
    expect(patchCalls).toHaveLength(1);

    resolvePatch(jsonResponse({ error: "Server busy" }, 503));

    expect(await screen.findByRole("alert")).toHaveTextContent("Server busy");
    expect(saveButton).toHaveTextContent("Save Changes");
    expect(saveButton).toHaveAttribute("aria-disabled", "false");
    expect(saveButton).toHaveFocus();
    expect(titleInput).toBeEnabled();
    expect(contentInput).toBeEnabled();
  });
});

describe("lesson progress", () => {
  const makeParams = (lessonId = "lesson-1", moduleId = "module-1") =>
    ({
      id: "course-1",
      moduleId,
      lessonId,
    }) as unknown as Promise<{ id: string; moduleId: string; lessonId: string }>;

  const jsonResponse = (data: unknown, status = 200) =>
    ({
      ok: status < 400,
      status,
      json: async () => data,
      headers: { get: () => null },
    }) as unknown as Response;

  const baseProgress = {
    completedLessonIds: [] as string[],
    completedCount: 0,
    totalCount: 2,
    percent: 0,
    isComplete: false,
    continueLesson: { moduleId: "module-1", lessonId: "lesson-1", title: "Limits" },
    lastVisitedAt: null as string | null,
  };

  function setupProgressFetch(options?: {
    lessons?: Record<string, Record<string, unknown>>;
    modules?: Array<Record<string, unknown>>;
    progress?: typeof baseProgress | "fail";
    permissions?: { canEdit: boolean; isSharedWith: boolean };
    onProgressPatch?: (url: string, body: Record<string, unknown>) => Promise<Response> | Response;
  }) {
    const lessons: Record<string, Record<string, unknown>> = options?.lessons ?? {
      "lesson-1": {
        _id: "lesson-1",
        title: "Limits",
        contentType: "text",
        content: "Lesson 1 content",
        isPublished: true,
        generationStatus: "completed",
        learningResources: [
          {
            title: "Practice",
            url: "https://example.com/practice",
            description: "Practice",
            type: "exercise",
            requiresSignup: false,
          },
        ],
      },
      "lesson-2": {
        _id: "lesson-2",
        title: "Derivatives",
        contentType: "text",
        content: "Lesson 2 content",
        isPublished: true,
        generationStatus: "completed",
        learningResources: [
          {
            title: "Practice",
            url: "https://example.com/practice",
            description: "Practice",
            type: "exercise",
            requiresSignup: false,
          },
        ],
      },
    };
    const modules = options?.modules ?? [
      {
        _id: "module-1",
        title: "Module 1",
        isPublished: true,
        lessons: [
          { _id: "lesson-1", title: "Limits", isPublished: true },
          { _id: "lesson-2", title: "Derivatives", isPublished: true },
        ],
      },
    ];
    const currentProgress =
      options?.progress && options.progress !== "fail"
        ? { ...options.progress, completedLessonIds: [...options.progress.completedLessonIds] }
        : { ...baseProgress, completedLessonIds: [...baseProgress.completedLessonIds] };
    const perms = options?.permissions ?? { canEdit: true, isSharedWith: false };

    global.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u === "/api/ai/credits") return jsonResponse({ remaining: 10 });
      if (u === "/api/courses/course-1/modules") return jsonResponse({ modules });
      if (u === "/api/courses/course-1/progress") {
        if (options?.progress === "fail") {
          return jsonResponse({ error: "Server error" }, 500);
        }
        return jsonResponse(currentProgress);
      }
      if (u.endsWith("/progress") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        if (options?.onProgressPatch) {
          return options.onProgressPatch(u, body);
        }
        const match = u.match(/\/lessons\/([^/]+)\/progress$/);
        const targetId = match?.[1] ?? "lesson-1";
        if (body.done === true && !currentProgress.completedLessonIds.includes(targetId)) {
          currentProgress.completedLessonIds = [...currentProgress.completedLessonIds, targetId];
        } else if (body.done === false) {
          currentProgress.completedLessonIds = currentProgress.completedLessonIds.filter(
            (x) => x !== targetId
          );
        }
        currentProgress.completedCount = currentProgress.completedLessonIds.length;
        currentProgress.percent = Math.floor(
          (currentProgress.completedCount * 100) / currentProgress.totalCount
        );
        currentProgress.isComplete =
          currentProgress.totalCount > 0 &&
          currentProgress.completedCount === currentProgress.totalCount;
        currentProgress.continueLesson = currentProgress.isComplete
          ? null
          : currentProgress.completedLessonIds.includes("lesson-1")
            ? { moduleId: "module-1", lessonId: "lesson-2", title: "Derivatives" }
            : { moduleId: "module-1", lessonId: "lesson-1", title: "Limits" };
        if (body.visited) {
          currentProgress.lastVisitedAt = "2026-12-26T00:00:00.000Z";
        }
        return jsonResponse({
          lessonId: targetId,
          done: currentProgress.completedLessonIds.includes(targetId),
          completedAt: currentProgress.completedLessonIds.includes(targetId)
            ? "2026-12-26T00:00:00.000Z"
            : null,
          progress: { ...currentProgress },
        });
      }
      const lessonMatch = u.match(/\/lessons\/([^/]+)$/);
      if (lessonMatch && lessons[lessonMatch[1]]) {
        return jsonResponse({
          lesson: lessons[lessonMatch[1]],
          permissions: perms,
          isOwnedCourse: true,
        });
      }
      throw new Error(`Unexpected fetch ${u}`);
    }) as jest.Mock;
  }

  it("marks a lesson done for course creators, offers continueLesson, and supports undo", async () => {
    setupProgressFetch();
    render(<LessonDetailPage params={makeParams("lesson-1")} />);

    const markButton = await screen.findByRole("button", { name: "Mark as done" });
    fireEvent.click(markButton);

    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/marked as done/i);
    const nextLink = screen.getByRole("link", { name: "Next lesson: Derivatives" });
    expect(nextLink).toHaveAttribute(
      "href",
      "/courses/course-1/modules/module-1/lessons/lesson-2"
    );
    expect(nextLink).toHaveTextContent(/^Next lesson/);

    // Done mark appears in module lesson list with screen-reader text
    const sidebarLink = screen
      .getAllByRole("link")
      .find((el) => el.getAttribute("href") === "/courses/course-1/modules/module-1/lessons/lesson-1");
    expect(sidebarLink).toHaveTextContent(/Done/);

    // Undo reverts to Mark as done
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("button", { name: "Mark as done" })).toBeInTheDocument();

    const patchBodies = (global.fetch as jest.Mock).mock.calls
      .filter(([url, init]) => String(url).endsWith("/progress") && init?.method === "PATCH")
      .map(([, init]) => JSON.parse(String(init.body)));
    expect(patchBodies).toContainEqual({ done: true });
    expect(patchBodies).toContainEqual({ done: false });
  });

  it("shows a calm completion message with link to overview when the last lesson is marked done", async () => {
    setupProgressFetch({
      progress: {
        ...baseProgress,
        completedLessonIds: ["lesson-1"],
        completedCount: 1,
        percent: 50,
        continueLesson: { moduleId: "module-1", lessonId: "lesson-2", title: "Derivatives" },
      },
    });
    render(<LessonDetailPage params={makeParams("lesson-2")} />);

    fireEvent.click(await screen.findByRole("button", { name: "Mark as done" }));

    expect(await screen.findByText(/Course complete/i)).toBeInTheDocument();
    const overviewLink = screen.getByRole("link", { name: /Back to course overview/i });
    expect(overviewLink).toHaveAttribute("href", "/courses/course-1/overview");
  });

  it("keeps the previous state and shows an error toast on failed save", async () => {
    setupProgressFetch({
      onProgressPatch: async (_url, body) => {
        if (body.visited) {
          return jsonResponse({
            lessonId: "lesson-1",
            done: false,
            completedAt: null,
            progress: baseProgress,
          });
        }
        return jsonResponse({ error: "Could not save progress right now" }, 500);
      },
    });
    render(<LessonDetailPage params={makeParams("lesson-1")} />);

    fireEvent.click(await screen.findByRole("button", { name: "Mark as done" }));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("Could not save progress right now");
    });
    expect(screen.getByRole("button", { name: "Mark as done" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("blocks double clicks while saving lesson progress", async () => {
    let resolveDone!: (res: Response) => void;
    setupProgressFetch({
      onProgressPatch: (_url, body) => {
        if (body.visited) {
          return jsonResponse({
            lessonId: "lesson-1",
            done: false,
            completedAt: null,
            progress: baseProgress,
          });
        }
        return new Promise<Response>((resolve) => {
          resolveDone = resolve;
        });
      },
    });
    render(<LessonDetailPage params={makeParams("lesson-1")} />);

    const markButton = await screen.findByRole("button", { name: "Mark as done" });
    fireEvent.click(markButton);
    fireEvent.click(markButton);

    await waitFor(() => {
      expect(markButton).toBeDisabled();
    });

    const doneCalls = (global.fetch as jest.Mock).mock.calls.filter(
      ([url, init]) =>
        String(url).endsWith("/progress") &&
        init?.method === "PATCH" &&
        "done" in JSON.parse(String(init.body))
    );
    expect(doneCalls).toHaveLength(1);

    resolveDone(
      jsonResponse({
        lessonId: "lesson-1",
        done: true,
        completedAt: "2026-12-26T00:00:00.000Z",
        progress: {
          ...baseProgress,
          completedLessonIds: ["lesson-1"],
          completedCount: 1,
          percent: 50,
          continueLesson: { moduleId: "module-1", lessonId: "lesson-2", title: "Derivatives" },
        },
      })
    );
    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();
  });

  it("ignores a late save response after moving to another lesson", async () => {
    let resolveLesson1Done!: (res: Response) => void;
    setupProgressFetch({
      onProgressPatch: (url, body) => {
        if (body.visited) {
          return jsonResponse({
            lessonId: url.includes("lesson-2") ? "lesson-2" : "lesson-1",
            done: false,
            completedAt: null,
            progress: baseProgress,
          });
        }
        if (url.includes("lesson-1") && body.done === true) {
          return new Promise<Response>((resolve) => {
            resolveLesson1Done = resolve;
          });
        }
        return jsonResponse({
          lessonId: "lesson-2",
          done: false,
          completedAt: null,
          progress: baseProgress,
        });
      },
    });

    const { rerender } = render(<LessonDetailPage params={makeParams("lesson-1")} />);
    fireEvent.click(await screen.findByRole("button", { name: "Mark as done" }));

    // Move to lesson 2 before lesson 1's save resolves
    rerender(<LessonDetailPage params={makeParams("lesson-2")} />);
    expect(await screen.findByText("Lesson 2 content")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark as done" })).toBeEnabled();

    // Now lesson 1's save resolves with a response claiming lesson-2 is also complete or an error
    resolveLesson1Done(
      jsonResponse({
        lessonId: "lesson-1",
        done: true,
        completedAt: "2026-12-26T00:00:00.000Z",
        progress: {
          ...baseProgress,
          completedLessonIds: ["lesson-1", "lesson-2"],
          completedCount: 2,
          percent: 100,
          isComplete: true,
          continueLesson: null,
        },
      })
    );

    // Wait a tick and verify lesson 2's state was NOT overwritten
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Mark as done" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Course complete/i)).not.toBeInTheDocument();
  });

  it("reports a visit once for published lessons without marking done, and stays silent if visit fails", async () => {
    setupProgressFetch({
      onProgressPatch: async () => jsonResponse({ error: "Transient error" }, 500),
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    await screen.findByText("Lesson 1 content");

    await waitFor(() => {
      const visitCalls = (global.fetch as jest.Mock).mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith("/lessons/lesson-1/progress") &&
          init?.method === "PATCH"
      );
      expect(visitCalls).toHaveLength(1);
      expect(JSON.parse(String(visitCalls[0][1].body))).toEqual({ visited: true });
      expect(visitCalls[0][1].headers).toEqual(
        expect.objectContaining({ "X-Requested-With": "XMLHttpRequest" })
      );
    });

    expect(mockToastError).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Mark as done" })).toBeInTheDocument();
  });

  it("hides Mark as done and skips visit reporting for draft lessons", async () => {
    setupProgressFetch({
      lessons: {
        "lesson-1": {
          _id: "lesson-1",
          title: "Draft Lesson",
          contentType: "text",
          content: "Draft body",
          isPublished: false,
          generationStatus: "completed",
          learningResources: [{ title: "R", url: "https://example.com", description: "d", type: "article", requiresSignup: false }],
        },
      },
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    await screen.findByText("Draft body");

    expect(screen.queryByRole("button", { name: "Mark as done" })).not.toBeInTheDocument();
    const progressPatches = (global.fetch as jest.Mock).mock.calls.filter(
      ([url, init]) => String(url).endsWith("/progress") && init?.method === "PATCH"
    );
    expect(progressPatches).toHaveLength(0);
  });

  it("hides Mark as done and skips visit reporting when the lesson's module is a draft", async () => {
    setupProgressFetch({
      modules: [
        {
          _id: "module-1",
          title: "Draft Module",
          isPublished: false,
          lessons: [{ _id: "lesson-1", title: "Limits", isPublished: true }],
        },
      ],
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    await screen.findByText("Lesson 1 content");

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Mark as done" })).not.toBeInTheDocument();
    });
    const progressPatches = (global.fetch as jest.Mock).mock.calls.filter(
      ([url, init]) => String(url).endsWith("/progress") && init?.method === "PATCH"
    );
    expect(progressPatches).toHaveLength(0);
  });

  it("hides Mark as done when the lesson has no content yet", async () => {
    setupProgressFetch({
      lessons: {
        "lesson-1": {
          _id: "lesson-1",
          title: "Empty Failed Lesson",
          contentType: "text",
          content: "",
          isPublished: true,
          generationStatus: "failed",
          learningResources: [],
        },
      },
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    await screen.findByRole("button", { name: "Retry generation" });
    expect(screen.queryByRole("button", { name: "Mark as done" })).not.toBeInTheDocument();
  });

  it("keeps the lesson page working when initial progress fails to load", async () => {
    setupProgressFetch({ progress: "fail" });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    expect(await screen.findByText("Lesson 1 content")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Mark as done" })).toBeEnabled();
  });

  it("hides Mark as done while initial progress GET is pending and ignores a slow GET after a newer mark", async () => {
    let resolveInitialGet!: (res: Response) => void;
    let resolveVisit!: (res: Response) => void;
    const doneProgress = {
      completedLessonIds: ["lesson-1"],
      completedCount: 1,
      totalCount: 2,
      percent: 50,
      isComplete: false,
      continueLesson: { moduleId: "module-1", lessonId: "lesson-2", title: "Derivatives" },
      lastVisitedAt: "2026-12-26T00:00:00.000Z",
    };

    setupProgressFetch();
    const baseFetch = global.fetch as jest.Mock;
    const baseImpl = baseFetch.getMockImplementation()!;
    baseFetch.mockImplementation((url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u === "/api/courses/course-1/progress") {
        return new Promise<Response>((resolve) => {
          resolveInitialGet = resolve;
        });
      }
      if (u.endsWith("/progress") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        if (body.visited) {
          return new Promise<Response>((resolve) => {
            resolveVisit = resolve;
          });
        }
        return Promise.resolve(
          jsonResponse({
            lessonId: "lesson-1",
            done: true,
            completedAt: "2026-12-26T00:00:00.000Z",
            progress: doneProgress,
          })
        );
      }
      return baseImpl(url, init);
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    expect(await screen.findByText("Lesson 1 content")).toBeInTheDocument();

    // While initial GET (and visit) are still in flight, do not flash Mark as done
    expect(screen.queryByRole("button", { name: "Mark as done" })).not.toBeInTheDocument();

    // Visit completes first with done: false, unlocking Mark as done
    resolveVisit(
      jsonResponse({
        lessonId: "lesson-1",
        done: false,
        completedAt: null,
        progress: { ...baseProgress, lastVisitedAt: "2026-12-26T00:00:00.000Z" },
      })
    );
    const markButton = await screen.findByRole("button", { name: "Mark as done" });
    fireEvent.click(markButton);
    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();

    // Now the slow initial GET resolves with stale undone progress; it must NOT overwrite the mark
    resolveInitialGet(jsonResponse({ ...baseProgress, completedLessonIds: [] }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Mark as done" })).not.toBeInTheDocument();
  });

  it("sends a visit only once per opened lesson even if the lesson re-renders through unpublished and published states", async () => {
    let savedLesson = {
      _id: "lesson-1",
      title: "Limits",
      contentType: "text",
      content: "Lesson 1 content",
      isPublished: true,
      generationStatus: "completed",
      learningResources: [
        {
          title: "Practice",
          url: "https://example.com/practice",
          description: "Practice",
          type: "exercise",
          requiresSignup: false,
        },
      ],
    };
    let patchCount = 0;

    setupProgressFetch();
    const baseFetch = global.fetch as jest.Mock;
    const baseImpl = baseFetch.getMockImplementation()!;
    baseFetch.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u === "/api/courses/course-1/modules/module-1/lessons/lesson-1" && init?.method === "PATCH") {
        patchCount += 1;
        savedLesson = { ...savedLesson, isPublished: patchCount !== 1 };
        return jsonResponse({ lesson: savedLesson });
      }
      if (u === "/api/courses/course-1/modules/module-1/lessons/lesson-1") {
        return jsonResponse({
          lesson: savedLesson,
          permissions: { canEdit: true, isSharedWith: false },
          isOwnedCourse: true,
        });
      }
      return baseImpl(url, init);
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    await screen.findByRole("button", { name: "Mark as done" });

    // Edit & save twice so isPublished flips true -> false -> true on the same opened lesson
    fireEvent.click(screen.getByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Mark as done" })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Lesson actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await screen.findByRole("button", { name: "Mark as done" });

    const visitCalls = (global.fetch as jest.Mock).mock.calls.filter(
      ([url, init]) =>
        String(url).endsWith("/lessons/lesson-1/progress") &&
        init?.method === "PATCH" &&
        JSON.parse(String(init.body)).visited === true
    );
    expect(visitCalls).toHaveLength(1);
  });

  it("drops a late visit response so it cannot overwrite a newer Mark as done", async () => {
    let resolveVisit!: (res: Response) => void;
    setupProgressFetch({
      onProgressPatch: (_url, body) => {
        if (body.visited) {
          return new Promise<Response>((resolve) => {
            resolveVisit = resolve;
          });
        }
        return jsonResponse({
          lessonId: "lesson-1",
          done: true,
          completedAt: "2026-12-26T00:00:00.000Z",
          progress: {
            ...baseProgress,
            completedLessonIds: ["lesson-1"],
            completedCount: 1,
            percent: 50,
            continueLesson: { moduleId: "module-1", lessonId: "lesson-2", title: "Derivatives" },
          },
        });
      },
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    fireEvent.click(await screen.findByRole("button", { name: "Mark as done" }));
    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();

    // Late visit response arrives with stale completedLessonIds: []
    resolveVisit(
      jsonResponse({
        lessonId: "lesson-1",
        done: false,
        completedAt: null,
        progress: { ...baseProgress, completedLessonIds: [] },
      })
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Mark as done" })).not.toBeInTheDocument();
  });

  it("does not render a Next lesson link when continueLesson points to the current lesson", async () => {
    setupProgressFetch({
      onProgressPatch: (_url, body) => {
        if (body.visited) {
          return jsonResponse({
            lessonId: "lesson-1",
            done: false,
            completedAt: null,
            progress: baseProgress,
          });
        }
        return jsonResponse({
          lessonId: "lesson-1",
          done: true,
          completedAt: "2026-12-26T00:00:00.000Z",
          progress: {
            ...baseProgress,
            completedLessonIds: ["lesson-1"],
            completedCount: 1,
            percent: 50,
            isComplete: false,
            continueLesson: { moduleId: "module-1", lessonId: "lesson-1", title: "Limits" },
          },
        });
      },
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    fireEvent.click(await screen.findByRole("button", { name: "Mark as done" }));
    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();
    expect(screen.queryByText("Next up")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Next lesson/i })).not.toBeInTheDocument();
  });

  it("renders a concise Next lesson link with accessible title and wraps long next-lesson titles", async () => {
    const longTitle =
      "A Very Long Lesson Title About Multivariable Calculus And Differential Geometry That Should Wrap Cleanly";
    setupProgressFetch({
      onProgressPatch: (_url, body) => {
        if (body.visited) {
          return jsonResponse({
            lessonId: "lesson-1",
            done: false,
            completedAt: null,
            progress: baseProgress,
          });
        }
        return jsonResponse({
          lessonId: "lesson-1",
          done: true,
          completedAt: "2026-12-26T00:00:00.000Z",
          progress: {
            ...baseProgress,
            completedLessonIds: ["lesson-1"],
            completedCount: 1,
            percent: 50,
            continueLesson: { moduleId: "module-1", lessonId: "lesson-2", title: longTitle },
          },
        });
      },
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    fireEvent.click(await screen.findByRole("button", { name: "Mark as done" }));

    const nextLink = await screen.findByRole("link", {
      name: `Next lesson: ${longTitle}`,
    });
    expect(nextLink.querySelector("span:not(.sr-only)")).toHaveTextContent("Next lesson");
    const titleEl = screen.getByText(longTitle);
    expect(titleEl.className).toContain("break-words");
  });

  it("moves focus between Mark as done and Undo only when focus was on the old button or body", async () => {
    let resolveDone!: (res: Response) => void;
    let deferSecond = false;
    setupProgressFetch({
      onProgressPatch: (_url, body) => {
        if (body.visited) {
          return jsonResponse({
            lessonId: "lesson-1",
            done: false,
            completedAt: null,
            progress: baseProgress,
          });
        }
        const makeRes = () =>
          jsonResponse({
            lessonId: "lesson-1",
            done: Boolean(body.done),
            completedAt: body.done ? "2026-12-26T00:00:00.000Z" : null,
            progress: {
              ...baseProgress,
              completedLessonIds: body.done ? ["lesson-1"] : [],
              completedCount: body.done ? 1 : 0,
              percent: body.done ? 50 : 0,
              continueLesson: body.done
                ? { moduleId: "module-1", lessonId: "lesson-2", title: "Derivatives" }
                : { moduleId: "module-1", lessonId: "lesson-1", title: "Limits" },
            },
          });
        if (deferSecond) {
          return new Promise<Response>((resolve) => {
            resolveDone = resolve;
          });
        }
        return makeRes();
      },
    });

    render(<LessonDetailPage params={makeParams("lesson-1")} />);
    const markButton = await screen.findByRole("button", { name: "Mark as done" });
    markButton.focus();
    fireEvent.click(markButton);

    const undoButton = await screen.findByRole("button", { name: "Undo" });
    await waitFor(() => expect(undoButton).toHaveFocus());

    // Undo moves focus back to Mark as done
    fireEvent.click(undoButton);
    const markButtonAgain = await screen.findByRole("button", { name: "Mark as done" });
    await waitFor(() => expect(markButtonAgain).toHaveFocus());

    // If the user moves focus elsewhere while saving, do NOT steal focus
    deferSecond = true;
    fireEvent.click(markButtonAgain);
    const backLink = screen.getByRole("link", { name: /Back to course/i });
    backLink.focus();
    expect(backLink).toHaveFocus();

    resolveDone(
      jsonResponse({
        lessonId: "lesson-1",
        done: true,
        completedAt: "2026-12-26T00:00:00.000Z",
        progress: {
          ...baseProgress,
          completedLessonIds: ["lesson-1"],
          completedCount: 1,
          percent: 50,
          continueLesson: { moduleId: "module-1", lessonId: "lesson-2", title: "Derivatives" },
        },
      })
    );

    await screen.findByRole("button", { name: "Undo" });
    expect(backLink).toHaveFocus();
  });
});
