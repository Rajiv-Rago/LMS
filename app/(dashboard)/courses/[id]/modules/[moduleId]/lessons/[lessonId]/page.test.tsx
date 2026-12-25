/**
 * @jest-environment jsdom
 */

import React from "react";
import { TextDecoder } from "node:util";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import LessonDetailPage from "./page";

const mockPush = jest.fn();
const mockRouter = { push: mockPush };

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
  useToast: () => ({
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  }),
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
      if (init?.method === "PATCH") {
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
      if (init?.method === "PATCH") {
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
      if (init?.method === "PATCH") {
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
      ([, init]) => init?.method === "PATCH"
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
      if (init?.method === "PATCH") {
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
      if (init?.method === "PATCH") {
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
      ([, init]) => init?.method === "PATCH"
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
