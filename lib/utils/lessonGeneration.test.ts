import {
  isLessonGenerationActive,
  isLessonPendingGeneration,
  LESSON_GENERATION_LEASE_MS,
  MAX_KEY_TAKEAWAY_LENGTH,
  MAX_KEY_TAKEAWAYS_COUNT,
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

  it("identifies pending lessons consistently with completion and lease state", () => {
    const now = Date.now();
    expect(isLessonPendingGeneration({ generationStatus: "completed", updatedAt: new Date(now) }, now)).toBe(false);
    expect(isLessonPendingGeneration({ generationStatus: "skeleton", updatedAt: new Date(now) }, now)).toBe(true);
    expect(isLessonPendingGeneration({ generationStatus: "failed", updatedAt: new Date(now) }, now)).toBe(true);
    expect(isLessonPendingGeneration({ generationStatus: undefined }, now)).toBe(true);
    expect(isLessonPendingGeneration({ generationStatus: "generating", updatedAt: new Date(now - 1000) }, now)).toBe(false);
    expect(isLessonPendingGeneration({ generationStatus: "generating", updatedAt: new Date(now - LESSON_GENERATION_LEASE_MS) }, now)).toBe(true);
  });

  it("determines whether a lesson was previously completed before the current attempt", () => {
    expect(wasLessonPreviouslyCompleted({ generationStatus: "completed", content: "Saved" })).toBe(true);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "completed", content: "" })).toBe(true);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "generating", content: "Saved before crash" })).toBe(true);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "generating", content: "   " })).toBe(false);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "skeleton", content: "" })).toBe(false);
    expect(wasLessonPreviouslyCompleted({ generationStatus: "failed", content: "" })).toBe(false);
  });

  it("strictly validates and trims generated lesson content and takeaways", () => {
    expect(
      validateGeneratedLessonContent({
        content: "  # Heading\n\nBody  ",
        keyTakeaways: ["  Point 1  ", "Point 2"],
      })
    ).toEqual({
      content: "# Heading\n\nBody",
      keyTakeaways: ["Point 1", "Point 2"],
    });

    expect(
      validateGeneratedLessonContent({ content: "Body", keyTakeaways: [] })
    ).toEqual({ content: "Body", keyTakeaways: [] });

    expect(() => validateGeneratedLessonContent({ keyTakeaways: [] })).toThrow("missing required fields");
    expect(() => validateGeneratedLessonContent({ content: "Body" })).toThrow("missing required fields");
    expect(() => validateGeneratedLessonContent({ content: "   ", keyTakeaways: [] })).toThrow("Invalid lesson content structure");
    expect(() => validateGeneratedLessonContent({ content: "Body", keyTakeaways: [42] })).toThrow("Invalid lesson content structure");
    expect(() => validateGeneratedLessonContent({ content: "Body", keyTakeaways: ["   "] })).toThrow("Invalid lesson content structure");
    expect(() =>
      validateGeneratedLessonContent({
        content: "Body",
        keyTakeaways: ["x".repeat(MAX_KEY_TAKEAWAY_LENGTH + 1)],
      })
    ).toThrow("Invalid lesson content structure");
    expect(() =>
      validateGeneratedLessonContent({
        content: "Body",
        keyTakeaways: Array.from({ length: MAX_KEY_TAKEAWAYS_COUNT + 1 }, (_, i) => `Point ${i}`),
      })
    ).toThrow("Invalid lesson content structure");
  });
});
