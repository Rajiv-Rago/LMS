import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import { createTestUser, createTestCourse, createTestModule } from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { POST } from "@/app/api/courses/[id]/modules/[moduleId]/lessons/route";
import { PATCH } from "@/app/api/courses/[id]/modules/[moduleId]/lessons/[lessonId]/route";
import Lesson from "@/lib/models/Lesson";
import { isLessonPendingGeneration } from "@/lib/utils/lessonGeneration";

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

async function setup() {
  const { user, token } = await createTestUser();
  const { course } = await createTestCourse(user._id);
  const { module: mod } = await createTestModule(course._id);
  const params = { id: course._id.toString(), moduleId: mod._id.toString() };
  const base = `/api/courses/${params.id}/modules/${params.moduleId}/lessons`;

  const create = async (body: Record<string, unknown>) =>
    parseResponse<{ lesson: { _id: string }; error?: string }>(
      await POST(buildRequest("POST", base, { token, body }), {
        params: Promise.resolve(params),
      })
    );
  const update = async (lessonId: string, body: Record<string, unknown>) =>
    parseResponse<{ error?: string }>(
      await PATCH(buildRequest("PATCH", `${base}/${lessonId}`, { token, body }), {
        params: Promise.resolve({ ...params, lessonId }),
      })
    );
  return { params, create, update };
}

describe("lesson links", () => {
  it("creates a lesson whose link fields are empty strings, storing no link", async () => {
    const { create } = await setup();

    const { status, data } = await create({ title: "Text", videoUrl: "", fileUrl: "" });

    expect(status).toBe(201);
    const stored = await Lesson.findById(data.lesson._id).lean();
    expect(stored!.videoUrl).toBeUndefined();
    expect(stored!.fileUrl).toBeUndefined();
  });

  it("saves an ordinary text edit that sends empty link fields", async () => {
    const { create, update } = await setup();
    const { data } = await create({ title: "Text", content: "Old" });

    const { status } = await update(data.lesson._id, {
      title: "Text",
      contentType: "text",
      content: "New",
      videoUrl: "",
      fileUrl: "",
      aiContext: "",
    });

    expect(status).toBe(200);
    expect((await Lesson.findById(data.lesson._id))!.content).toBe("New");
  });

  it.each(["", null])("clears links and video details sent as %p", async (empty) => {
    const { create, update } = await setup();
    const { data } = await create({
      title: "Video",
      videoUrl: "https://www.youtube.com/embed/abc",
      fileUrl: "https://example.com/a.pdf",
    });
    await Lesson.updateOne(
      { _id: data.lesson._id },
      { youtubeMetadata: { videoId: "abc", channelName: "C" } }
    );

    const { status } = await update(data.lesson._id, { videoUrl: empty, fileUrl: empty });

    expect(status).toBe(200);
    const stored = await Lesson.findById(data.lesson._id);
    expect(stored!.videoUrl).toBeUndefined();
    expect(stored!.fileUrl).toBeUndefined();
    expect(stored!.youtubeMetadata?.videoId).toBeUndefined();
    // A text lesson with neither content nor video is waiting to be generated
    expect(isLessonPendingGeneration(stored!.toObject())).toBe(true);
  });

  it("leaves omitted links unchanged", async () => {
    const { create, update } = await setup();
    const { data } = await create({
      title: "Video",
      videoUrl: "https://example.com/v",
      fileUrl: "https://example.com/a.pdf",
    });

    await update(data.lesson._id, { title: "Renamed" });

    const stored = await Lesson.findById(data.lesson._id);
    expect(stored!.videoUrl).toBe("https://example.com/v");
    expect(stored!.fileUrl).toBe("https://example.com/a.pdf");
  });

  it.each(["not a url", "javascript:alert(1)", " "])(
    "still rejects %p as a link on create and update",
    async (bad) => {
      const { create, update } = await setup();
      const { data } = await create({ title: "Text" });

      for (const field of ["videoUrl", "fileUrl"]) {
        expect((await create({ title: "Bad", [field]: bad })).status).toBe(400);
        expect((await update(data.lesson._id, { [field]: bad })).status).toBe(400);
      }
    }
  );
});
