import {
  isAuthoredLesson,
  isLessonGenerationActive,
  isLessonPendingGeneration,
  isResourceRefreshActive,
  LESSON_GENERATION_LEASE_MS,
  MAX_KEY_TAKEAWAY_LENGTH,
  MAX_KEY_TAKEAWAYS_COUNT,
  RESOURCE_REFRESH_LEASE_MS,
  validateGeneratedLessonContent,
  wasLessonPreviouslyCompleted,
} from "./lessonGeneration";

describe("lessonGeneration utilities", () => {
  it("unlocks a generation at the lease deadline while protecting recent attempts", () => {
    const now = Date.now();
    expect(isLessonGenerationActive({ generationStatus: "generating", updatedAt: new Date(now - 1000) }, now)).toBe(true);
    expect(isLessonGenerationActive({ generationStatus: "generating", updatedAt: new Date(now - LESSON_GENERATION_LEASE_MS) }, now)).toBe(false);
    expect(isLessonGenerationActive({ generationStatus: "failed", updatedAt: new Date(now) }, now)).toBe(false);
    expect(isLessonGenerationActive({ generationStatus: "generating" }, now)).toBe(true);
  });

  it("tracks active vs expired resource refresh leases", () => {
    const now = Date.now();
    expect(isResourceRefreshActive({ resourceRefreshStartedAt: null }, now)).toBe(false);
    expect(isResourceRefreshActive({ resourceRefreshStartedAt: new Date(now - 1000) }, now)).toBe(true);
    expect(
      isResourceRefreshActive(
        { resourceRefreshStartedAt: new Date(now - RESOURCE_REFRESH_LEASE_MS) },
        now
      )
    ).toBe(false);
  });

  it("detects authored lessons without generationStatus", () => {
    expect(isAuthoredLesson({ generationStatus: undefined, content: "Teacher content" })).toBe(true);
    expect(isAuthoredLesson({ generationStatus: undefined, content: "", videoUrl: "https://example.com/v" })).toBe(true);
    expect(isAuthoredLesson({ generationStatus: undefined, content: "   ", videoUrl: "" })).toBe(false);
    expect(isAuthoredLesson({ generationStatus: "skeleton", content: "Draft" })).toBe(false);
    expect(isAuthoredLesson({ generationStatus: "completed", content: "Saved" })).toBe(false);
  });

  it("identifies pending lessons consistently with completion, authored content, video type, and leases", () => {
    const now = Date.now();
    expect(isLessonPendingGeneration({ generationStatus: "completed", content: "Saved" }, now)).toBe(false);
    expect(isLessonPendingGeneration({ generationStatus: "completed", content: "" }, now)).toBe(true);
    expect(isLessonPendingGeneration({ generationStatus: "skeleton", content: "Edited" }, now)).toBe(false);
    expect(isLessonPendingGeneration({ generationStatus: "skeleton", updatedAt: new Date(now) }, now)).toBe(true);
    expect(isLessonPendingGeneration({ generationStatus: "failed", updatedAt: new Date(now) }, now)).toBe(true);
    expect(isLessonPendingGeneration({ contentType: "text", generationStatus: undefined, content: "" }, now)).toBe(true);
    expect(isLessonPendingGeneration({ contentType: "text", generationStatus: undefined, content: "   " }, now)).toBe(true);
    expect(isLessonPendingGeneration({ contentType: "text", generationStatus: undefined, content: "Authored body" }, now)).toBe(false);
    expect(isLessonPendingGeneration({ contentType: "text", generationStatus: undefined, content: "", videoUrl: "https://youtu.be/abc" }, now)).toBe(false);
    expect(isLessonPendingGeneration({ contentType: "video", generationStatus: "skeleton", content: "" }, now)).toBe(false);
    expect(isLessonPendingGeneration({ contentType: "file", generationStatus: undefined, content: "" }, now)).toBe(false);
    expect(isLessonPendingGeneration({ generationStatus: "generating", updatedAt: new Date(now - 1000) }, now)).toBe(false);
    expect(isLessonPendingGeneration({ generationStatus: "generating", updatedAt: new Date(now - LESSON_GENERATION_LEASE_MS) }, now)).toBe(true);
    expect(isLessonPendingGeneration({ generationStatus: "skeleton", resourceRefreshStartedAt: new Date(now - 1000) }, now)).toBe(false);
    expect(isLessonPendingGeneration({ generationStatus: "skeleton", resourceRefreshStartedAt: new Date(now - RESOURCE_REFRESH_LEASE_MS) }, now)).toBe(true);
  });

  it("determines whether a lesson was previously completed before the current attempt", () => {
    expect(wasLessonPreviouslyCompleted({ generationStatus: "completed", content: "Saved" })).toBe(true);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "completed", content: "" })).toBe(true);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "generating", content: "Saved before crash" })).toBe(true);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "generating", content: "   " })).toBe(false);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "skeleton", content: "" })).toBe(false);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "failed", content: "" })).toBe(false);
  });

  it("validates non-empty content and normalizes blank, excess, and overlong takeaways", () => {
    expect(
      validateGeneratedLessonContent({
        content: "  # Heading\n\nBody  ",
        keyTakeaways: ["  Point 1  ", "", "   ", "Point 2"],
      })
    ).toEqual({
      content: "# Heading\n\nBody",
      keyTakeaways: ["Point 1", "Point 2"],
    });

    expect(
      validateGeneratedLessonContent({ content: "Body", keyTakeaways: [] })
    ).toEqual({ content: "Body", keyTakeaways: [] });

    // More than 20 takeaways: drops blanks, keeps first 20, shortens > 500 chars
    const manyTakeaways = [
      "   ",
      "x".repeat(MAX_KEY_TAKEAWAY_LENGTH + 50),
      ...Array.from({ length: MAX_KEY_TAKEAWAYS_COUNT + 5 }, (_, i) => `Point ${i + 1}`),
    ];
    const normalized = validateGeneratedLessonContent({
      content: "Body",
      keyTakeaways: manyTakeaways,
    });
    expect(normalized.keyTakeaways).toHaveLength(MAX_KEY_TAKEAWAYS_COUNT);
    expect(normalized.keyTakeaways[0]).toHaveLength(MAX_KEY_TAKEAWAY_LENGTH);
    expect(normalized.keyTakeaways[1]).toBe("Point 1");
    expect(normalized.keyTakeaways[19]).toBe("Point 19");

    // Empty content and structural mismatches still fail
    expect(() => validateGeneratedLessonContent({ keyTakeaways: [] })).toThrow("missing required fields");
    expect(() => validateGeneratedLessonContent({ content: "Body" })).toThrow("missing required fields");
    expect(() => validateGeneratedLessonContent({ content: "   ", keyTakeaways: [] })).toThrow("Invalid lesson content structure");
    expect(() => validateGeneratedLessonContent({ content: "Body", keyTakeaways: [42] })).toThrow("Invalid lesson content structure");
  });
});
