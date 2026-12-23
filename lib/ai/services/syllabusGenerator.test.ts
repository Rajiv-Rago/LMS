import { SyllabusGeneratorService } from "./syllabusGenerator";

jest.mock("./webResearch", () => ({ researchTopic: jest.fn().mockResolvedValue([]) }));

// Mock createAIProvider to return our mock provider
const mockGenerateText = jest.fn();
jest.mock("../index", () => ({
  createAIProvider: () => ({
    name: "openai",
    chat: jest.fn(),
    generateText: mockGenerateText,
  }),
}));

describe("SyllabusGeneratorService", () => {
  let service: SyllabusGeneratorService;

  beforeEach(() => {
    mockGenerateText.mockReset();
    service = new SyllabusGeneratorService({
      provider: "openai",
      apiKey: "test-key",
    });
  });

  const validSyllabusJson = JSON.stringify({
    courseTitle: "Intro to TypeScript",
    courseDescription: "Learn TypeScript from scratch.",
    modules: [
      {
        title: "Getting Started",
        description: "Set up your environment.",
        order: 0,
        lessons: [
          { title: "Installing TypeScript", outline: "How to install TS.", order: 0 },
          { title: "First Program", outline: "Write your first TS program.", order: 1 },
          { title: "Types Overview", outline: "Overview of type system.", order: 2 },
        ],
      },
      {
        title: "Advanced Types",
        description: "Generics, unions, and more.",
        order: 1,
        lessons: [
          { title: "Generics", outline: "Learn about generics.", order: 0 },
          { title: "Union Types", outline: "Union and intersection types.", order: 1 },
          { title: "Type Guards", outline: "Using type guards.", order: 2 },
        ],
      },
    ],
  });

  it("generates a valid syllabus", async () => {
    mockGenerateText.mockResolvedValue({
      content: validSyllabusJson,
      finishReason: "stop",
      usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
    });

    const result = await service.generateSyllabus({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
    });

    expect(result.syllabus.courseTitle).toBe("Intro to TypeScript");
    expect(result.syllabus.modules).toHaveLength(2);
    expect(result.syllabus.modules[0].lessons).toHaveLength(3);
    expect(result.usage).toEqual({
      promptTokens: 100,
      completionTokens: 200,
      totalTokens: 300,
    });
  });

  it("passes correct options to provider", async () => {
    mockGenerateText.mockResolvedValue({
      content: validSyllabusJson,
      finishReason: "stop",
    });

    await service.generateSyllabus({
      topic: "TypeScript",
      targetLevel: "advanced",
      estimatedDuration: "8 weeks",
      additionalContext: "Focus on type-level programming",
    });

    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    const [prompt, options] = mockGenerateText.mock.calls[0];
    expect(prompt).toContain("TypeScript");
    expect(prompt).toContain("advanced");
    expect(prompt).toContain("8 weeks");
    expect(prompt).toContain("Focus on type-level programming");
    expect(options.maxTokens).toBe(4096);
    expect(options.temperature).toBe(0.7);
    expect(options.responseSchema).toMatchObject({
      type: "object", required: ["courseTitle", "courseDescription", "modules"], additionalProperties: false,
    });
  });

  it("requests the hybrid lesson fields when videos are enabled", async () => {
    mockGenerateText.mockResolvedValue({ content: validSyllabusJson });
    await service.generateSyllabus({ topic: "Python", targetLevel: "beginner", estimatedDuration: "4 weeks", includeVideos: true });
    const schema = mockGenerateText.mock.calls[0][1].responseSchema;
    expect(schema.properties.modules.items.properties.lessons.items.required).toEqual([
      "title", "outline", "order", "contentType", "videoSearchQuery",
    ]);
  });

  it("identifies output-token truncation before attempting to parse incomplete JSON", async () => {
    mockGenerateText.mockResolvedValue({ content: '{"courseTitle":', finishReason: "length" });
    await expect(service.generateSyllabus({ topic: "Python", targetLevel: "beginner", estimatedDuration: "4 weeks" }))
      .rejects.toThrow("Syllabus output was truncated");
  });

  it("keeps a beginner's deep course focused on the selected goal", async () => {
    mockGenerateText.mockResolvedValue({ content: validSyllabusJson });
    await service.generateSyllabus({
      topic: "Python", targetLevel: "advanced", complexity: "deep", estimatedDuration: "6 hours",
      learnerProfile: {
        goals: ["Automate spreadsheets"], startingLevel: "beginner", selfReportedLevel: "unsure",
        observedStrengths: ["Loops"], observedGaps: ["Files"], assumptions: ["Tentative"], assessmentSkipped: false,
        prerequisiteCoverage: ["File handling"], uncertainties: ["Exception handling has not been checked"],
      },
    });
    const [prompt, options] = mockGenerateText.mock.calls[0];
    expect(prompt).toContain("Target Level: beginner");
    expect(prompt).toContain("Course Depth: deep");
    expect(prompt).toContain("Automate spreadsheets");
    expect(prompt).toContain("File handling");
    expect(prompt).toContain("Exception handling has not been checked");
    expect(options.systemPrompt).toContain("retain short prerequisite refreshers");
    expect(options.systemPrompt).toContain("Spend most teaching and practice on demonstrated gaps");
  });

  it("throws on missing required fields in response", async () => {
    mockGenerateText.mockResolvedValue({
      content: JSON.stringify({ courseTitle: "Test" }), // missing courseDescription and modules
      finishReason: "stop",
    });

    await expect(
      service.generateSyllabus({
        topic: "Test",
        targetLevel: "beginner",
        estimatedDuration: "1 week",
      })
    ).rejects.toThrow("missing required fields");
  });

  it("throws on invalid module structure", async () => {
    mockGenerateText.mockResolvedValue({
      content: JSON.stringify({
        courseTitle: "Test",
        courseDescription: "Test desc",
        modules: [{ title: "Module 1" }], // missing lessons
      }),
      finishReason: "stop",
    });

    await expect(
      service.generateSyllabus({
        topic: "Test",
        targetLevel: "beginner",
        estimatedDuration: "1 week",
      })
    ).rejects.toThrow("missing title or lessons");
  });

  it("throws on invalid lesson structure", async () => {
    mockGenerateText.mockResolvedValue({
      content: JSON.stringify({
        courseTitle: "Test",
        courseDescription: "Test desc",
        modules: [
          {
            title: "Module 1",
            lessons: [{ title: "Lesson 1" }], // missing outline
          },
        ],
      }),
      finishReason: "stop",
    });

    await expect(
      service.generateSyllabus({
        topic: "Test",
        targetLevel: "beginner",
        estimatedDuration: "1 week",
      })
    ).rejects.toThrow("missing title or outline");
  });

  it("handles markdown-wrapped JSON responses", async () => {
    const wrappedJson = "```json\n" + validSyllabusJson + "\n```";
    mockGenerateText.mockResolvedValue({
      content: wrappedJson,
      finishReason: "stop",
    });

    const result = await service.generateSyllabus({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
    });

    expect(result.syllabus.courseTitle).toBe("Intro to TypeScript");
  });

  it("throws on completely invalid JSON", async () => {
    mockGenerateText.mockResolvedValue({
      content: "This is not JSON at all",
      finishReason: "stop",
    });

    await expect(
      service.generateSyllabus({
        topic: "Test",
        targetLevel: "beginner",
        estimatedDuration: "1 week",
      })
    ).rejects.toThrow();
  });

  it.each([
    [
      "empty modules array",
      JSON.stringify({ courseTitle: "AI", courseDescription: "Intro", modules: [] }),
    ],
    [
      "module with empty lessons array",
      JSON.stringify({
        courseTitle: "AI",
        courseDescription: "Intro",
        modules: [{ title: "Mod 1", description: "Desc", lessons: [] }],
      }),
    ],
    [
      "whitespace-only courseTitle",
      JSON.stringify({
        courseTitle: "   ",
        courseDescription: "Intro",
        modules: [{ title: "Mod 1", lessons: [{ title: "L1", outline: "O1" }] }],
      }),
    ],
    [
      "courseTitle over 200 chars",
      JSON.stringify({
        courseTitle: "x".repeat(201),
        courseDescription: "Intro",
        modules: [{ title: "Mod 1", lessons: [{ title: "L1", outline: "O1" }] }],
      }),
    ],
    [
      "courseDescription over 5000 chars",
      JSON.stringify({
        courseTitle: "AI",
        courseDescription: "x".repeat(5001),
        modules: [{ title: "Mod 1", lessons: [{ title: "L1", outline: "O1" }] }],
      }),
    ],
    [
      "module title over 200 chars",
      JSON.stringify({
        courseTitle: "AI",
        courseDescription: "Intro",
        modules: [{ title: "x".repeat(201), lessons: [{ title: "L1", outline: "O1" }] }],
      }),
    ],
    [
      "lesson title over 200 chars",
      JSON.stringify({
        courseTitle: "AI",
        courseDescription: "Intro",
        modules: [{ title: "Mod 1", lessons: [{ title: "x".repeat(201), outline: "O1" }] }],
      }),
    ],
    [
      "lesson outline over 2000 chars",
      JSON.stringify({
        courseTitle: "AI",
        courseDescription: "Intro",
        modules: [{ title: "Mod 1", lessons: [{ title: "L1", outline: "x".repeat(2001) }] }],
      }),
    ],
    [
      "videoSearchQuery over 2000 chars",
      JSON.stringify({
        courseTitle: "AI",
        courseDescription: "Intro",
        modules: [
          {
            title: "Mod 1",
            lessons: [
              {
                title: "L1",
                outline: "O1",
                contentType: "video",
                videoSearchQuery: "x".repeat(2001),
              },
            ],
          },
        ],
      }),
    ],
    [
      "invalid contentType",
      JSON.stringify({
        courseTitle: "AI",
        courseDescription: "Intro",
        modules: [
          {
            title: "Mod 1",
            lessons: [{ title: "L1", outline: "O1", contentType: "podcast" }],
          },
        ],
      }),
    ],
    [
      "negative order",
      JSON.stringify({
        courseTitle: "AI",
        courseDescription: "Intro",
        modules: [{ title: "Mod 1", order: -1, lessons: [{ title: "L1", outline: "O1" }] }],
      }),
    ],
  ])("strictly rejects malformed syllabus: %s", async (_label, content) => {
    mockGenerateText.mockResolvedValueOnce({ content, finishReason: "stop" });

    await expect(
      service.generateSyllabus({
        topic: "Test",
        targetLevel: "beginner",
        estimatedDuration: "1 week",
      })
    ).rejects.toThrow("Invalid syllabus structure");
  });

  it("accepts valid hybrid video fields, defaults missing descriptions/orders, and trims values", async () => {
    mockGenerateText.mockResolvedValueOnce({
      content: JSON.stringify({
        courseTitle: "  Hybrid Course  ",
        courseDescription: "  Learn with text and video.  ",
        modules: [
          {
            title: "  Module 1  ",
            lessons: [
              {
                title: "  Theory Lesson  ",
                outline: "  Core concepts  ",
                contentType: "text",
                videoSearchQuery: "",
              },
              {
                title: "  Walkthrough  ",
                outline: "  Hands-on demo  ",
                contentType: "video",
                videoSearchQuery: "  typescript generics tutorial  ",
              },
            ],
          },
        ],
      }),
      finishReason: "stop",
    });

    const result = await service.generateSyllabus({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "2 weeks",
      includeVideos: true,
    });

    expect(result.syllabus.courseTitle).toBe("Hybrid Course");
    expect(result.syllabus.courseDescription).toBe("Learn with text and video.");
    expect(result.syllabus.modules[0]).toEqual({
      title: "Module 1",
      description: "",
      order: 0,
      lessons: [
        {
          title: "Theory Lesson",
          outline: "Core concepts",
          order: 0,
          contentType: "text",
          videoSearchQuery: "",
        },
        {
          title: "Walkthrough",
          outline: "Hands-on demo",
          order: 1,
          contentType: "video",
          videoSearchQuery: "typescript generics tutorial",
        },
      ],
    });
  });
});
