import { selectLearningResources } from "./learningResources";
jest.mock("./learningResources", () => ({ selectLearningResources: jest.fn().mockResolvedValue([]) }));
import { LessonContentGeneratorService } from "./lessonContentGenerator";

const mockGenerateText = jest.fn();
jest.mock("../index", () => ({
  createAIProvider: () => ({
    name: "openai",
    chat: jest.fn(),
    generateText: mockGenerateText,
  }),
}));

describe("LessonContentGeneratorService", () => {
  let service: LessonContentGeneratorService;

  beforeEach(() => {
    mockGenerateText.mockReset();
    service = new LessonContentGeneratorService({
      provider: "openai",
      apiKey: "test-key",
    });
  });

  const validContentJson = JSON.stringify({
    content: "# Introduction\n\nThis lesson covers TypeScript basics...",
    keyTakeaways: [
      "TypeScript adds static types to JavaScript",
      "Types help catch errors at compile time",
      "TypeScript compiles to plain JavaScript",
    ],
  });

  it("generates valid lesson content", async () => {
    mockGenerateText.mockResolvedValue({
      content: validContentJson,
      finishReason: "stop",
      usage: { promptTokens: 50, completionTokens: 100, totalTokens: 150 },
    });

    const result = await service.generateLessonContent({
      courseTitle: "TypeScript 101",
      courseDescription: "Learn TypeScript",
      moduleTitle: "Getting Started",
      lessonTitle: "Introduction",
      lessonOutline: "Overview of TypeScript",
      targetLevel: "beginner",
    });

    expect(result.content.content).toContain("TypeScript basics");
    expect(result.content.keyTakeaways).toHaveLength(3);
    expect(result.usage!.totalTokens).toBe(150);
  });

  it("passes correct prompt to provider", async () => {
    mockGenerateText.mockResolvedValue({
      content: validContentJson,
      finishReason: "stop",
    });

    await service.generateLessonContent({
      courseTitle: "TypeScript 101",
      courseDescription: "Learn TS",
      moduleTitle: "Basics",
      lessonTitle: "Variables",
      lessonOutline: "Variable declarations",
      targetLevel: "intermediate",
      previousLessonsSummary: "We covered types last time.",
    });

    const [prompt, options] = mockGenerateText.mock.calls[0];
    expect(prompt).toContain("TypeScript 101");
    expect(prompt).toContain("Basics");
    expect(prompt).toContain("Variables");
    expect(prompt).toContain("intermediate");
    expect(prompt).toContain("We covered types last time.");
    expect(options.maxTokens).toBe(4096);
    expect(options.temperature).toBe(0.7);
  });

  it("uses deep content with beginner explanations and the learner's goals", async () => {
    mockGenerateText.mockResolvedValue({ content: validContentJson });
    await service.generateLessonContent({
      courseTitle: "Python", courseDescription: "Automation", moduleTitle: "Basics",
      lessonTitle: "Loops", lessonOutline: "Loop over files", targetLevel: "beginner", courseDepth: "deep",
      learnerProfile: {
        goals: ["Automate payroll"], startingLevel: "beginner", selfReportedLevel: "unsure",
        observedStrengths: [], observedGaps: [], assumptions: [], assessmentSkipped: true,
      },
    });
    const [prompt] = mockGenerateText.mock.calls[0];
    expect(prompt).toContain("Target Level: beginner");
    expect(prompt).toContain("Content Depth: THOROUGH");
    expect(prompt).toContain("Automate payroll");
  });

  it("only stores URLs returned by research, not model-invented sources", async () => {
    mockGenerateText.mockResolvedValue({
      content: JSON.stringify({ content: "Lesson", keyTakeaways: ["Takeaway"], sources: [{ title: "Invented", url: "https://made-up.example" }] }),
      sources: [{ title: "Read page", url: "https://example.com/read" }],
    });
    const result = await service.generateLessonContent({
      courseTitle: "Test", courseDescription: "Test", moduleTitle: "Test",
      lessonTitle: "Test", lessonOutline: "Test", targetLevel: "beginner",
    });
    expect(mockGenerateText.mock.calls[0][1]).toMatchObject({ webResearch: true });
    expect(result.content.sources).toEqual([{ title: "Read page", url: "https://example.com/read" }]);
  });

  it("throws on missing content field", async () => {
    mockGenerateText.mockResolvedValue({
      content: JSON.stringify({ keyTakeaways: ["point 1"] }), // missing content
      finishReason: "stop",
    });

    await expect(
      service.generateLessonContent({
        courseTitle: "Test",
        courseDescription: "Test",
        moduleTitle: "Test",
        lessonTitle: "Test",
        lessonOutline: "Test",
        targetLevel: "beginner",
      })
    ).rejects.toThrow("missing required fields");
  });

  it("throws on missing keyTakeaways", async () => {
    mockGenerateText.mockResolvedValue({
      content: JSON.stringify({ content: "Some content" }), // missing keyTakeaways
      finishReason: "stop",
    });

    await expect(
      service.generateLessonContent({
        courseTitle: "Test",
        courseDescription: "Test",
        moduleTitle: "Test",
        lessonTitle: "Test",
        lessonOutline: "Test",
        targetLevel: "beginner",
      })
    ).rejects.toThrow("missing required fields");
  });

  it("handles markdown-wrapped JSON", async () => {
    mockGenerateText.mockResolvedValue({
      content: "```json\n" + validContentJson + "\n```",
      finishReason: "stop",
    });

    const result = await service.generateLessonContent({
      courseTitle: "Test",
      courseDescription: "Test",
      moduleTitle: "Test",
      lessonTitle: "Test",
      lessonOutline: "Test",
      targetLevel: "beginner",
    });

    expect(result.content.keyTakeaways).toHaveLength(3);
  });

  it("works without previousLessonsSummary", async () => {
    mockGenerateText.mockResolvedValue({
      content: validContentJson,
      finishReason: "stop",
    });

    await service.generateLessonContent({
      courseTitle: "Test",
      courseDescription: "Test",
      moduleTitle: "Test",
      lessonTitle: "Test",
      lessonOutline: "Test",
      targetLevel: "beginner",
    });

    const [prompt] = mockGenerateText.mock.calls[0];
    expect(prompt).not.toContain("previous lessons");
  });
});

describe("learning recommendations in generation", () => {
  const request = { courseTitle: "Calculus", courseDescription: "", moduleTitle: "Limits", lessonTitle: "Limits", lessonOutline: "", targetLevel: "beginner" as const };
  const resource = { title: "Practice", url: "https://example.com", description: "Practice limits.", type: "exercise", requiresSignup: false };
  beforeEach(() => { mockGenerateText.mockResolvedValue({ content: JSON.stringify({ content: "Lesson", keyTakeaways: [] }) }); });
  it("includes recommendations in queued generation", async () => {
    (selectLearningResources as jest.Mock).mockResolvedValue([resource]);
    const service = new LessonContentGeneratorService({ provider: "openai", apiKey: "test" });
    expect((await service.generateLessonContent(request)).content.learningResources).toEqual([resource]);
  });
  it("includes recommendations in streaming completion", async () => {
    mockGenerateText.mockResolvedValue({ content: "Lesson body" });
    (selectLearningResources as jest.Mock).mockResolvedValue([resource]);
    const service = new LessonContentGeneratorService({ provider: "openai", apiKey: "test" });
    const events = [];
    for await (const event of service.streamLessonContent(request)) events.push(event);
    expect(events.at(-1)).toEqual(expect.objectContaining({ learningResources: [resource] }));
  });
  it("does not fail the lesson when resource search fails", async () => {
    (selectLearningResources as jest.Mock).mockRejectedValue(new Error("search unavailable"));
    const service = new LessonContentGeneratorService({ provider: "openai", apiKey: "test" });
    expect((await service.generateLessonContent(request)).content.learningResources).toEqual([]);
  });

  it.each([
    ["whitespace content", JSON.stringify({ content: "   ", keyTakeaways: [] })],
    ["non-string takeaway", JSON.stringify({ content: "Body", keyTakeaways: [42] })],
  ])("rejects invalid JSON lesson output: %s", async (_label, content) => {
    mockGenerateText.mockResolvedValueOnce({ content, finishReason: "stop" });
    const service = new LessonContentGeneratorService({ provider: "openai", apiKey: "test" });
    await expect(service.generateLessonContent(request)).rejects.toThrow(
      "Invalid lesson content structure"
    );
  });

  it("normalizes blank, excess, and overlong takeaways in JSON output instead of failing", async () => {
    mockGenerateText.mockResolvedValueOnce({
      content: JSON.stringify({
        content: "  Lesson body  ",
        keyTakeaways: [
          "   ",
          `  ${"x".repeat(520)}  `,
          ...Array.from({ length: 24 }, (_, i) => `  Point ${i + 1}  `),
        ],
      }),
      finishReason: "stop",
    });
    const service = new LessonContentGeneratorService({ provider: "openai", apiKey: "test" });
    const result = await service.generateLessonContent(request);
    expect(result.content.content).toBe("Lesson body");
    expect(result.content.keyTakeaways).toHaveLength(20);
    expect(result.content.keyTakeaways[0]).toHaveLength(500);
    expect(result.content.keyTakeaways[1]).toBe("Point 1");
    expect(result.content.keyTakeaways[19]).toBe("Point 19");
  });

  it.each([
    ["whitespace-only stream", "   \n\t  "],
    ["takeaways without body", "## Key Takeaways\n- Only takeaway"],
  ])("rejects invalid streamed lesson output: %s", async (_label, streamedText) => {
    mockGenerateText.mockResolvedValueOnce({ content: streamedText });
    const service = new LessonContentGeneratorService({ provider: "openai", apiKey: "test" });
    const consume = async () => {
      for await (const event of service.streamLessonContent(request)) {
        void event;
      }
    };
    await expect(consume()).rejects.toThrow("Invalid lesson content structure");
  });

  it("normalizes excess and overlong takeaways in streamed lesson output", async () => {
    const bullets = [
      `- ${"a".repeat(550)}`,
      ...Array.from({ length: 25 }, (_, i) => `- Takeaway ${i + 1}`),
    ].join("\n");
    mockGenerateText.mockResolvedValueOnce({
      content: `Valid body\n\n## Key Takeaways\n${bullets}`,
    });
    const service = new LessonContentGeneratorService({ provider: "openai", apiKey: "test" });
    const events = [];
    for await (const event of service.streamLessonContent(request)) {
      events.push(event);
    }
    const complete = events.at(-1);
    expect(complete?.type).toBe("complete");
    if (complete?.type === "complete") {
      expect(complete.content).toBe("Valid body");
      expect(complete.keyTakeaways).toHaveLength(20);
      expect(complete.keyTakeaways[0]).toHaveLength(500);
    }
  });
});
