import mongoose from "mongoose";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import { createTestUser, createTestCourse } from "../../helpers/fixtures";
import { generateMetadata } from "@/app/(public)/courses/[id]/page";
import OGImage from "@/app/(public)/courses/[id]/opengraph-image";
import Course from "@/lib/models/Course";

jest.mock("next/og", () => ({
  ImageResponse: class {
    constructor(public element: unknown) {}
  },
}));

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

// What a signed-out visitor's page metadata and preview image are built from
async function preview(id: string) {
  const props = { params: Promise.resolve({ id }) };
  const metadata = await generateMetadata(props);
  const image = (await OGImage(props)) as unknown as { element: unknown };
  return { metadata, everything: JSON.stringify([metadata, image.element]) };
}

async function createCourse(overrides: Parameters<typeof createTestCourse>[1]) {
  const { user } = await createTestUser();
  const { course } = await createTestCourse(user._id, {
    title: "Secret Gardening",
    description: "Hidden beds",
    ...overrides,
  });
  return course._id.toString();
}

describe("signed-out course preview metadata", () => {
  it.each(["published", "unlisted"] as const)(
    "names a %s course",
    async (accessLevel) => {
      const { metadata } = await preview(await createCourse({ accessLevel }));

      expect(metadata.title).toBe("Secret Gardening | Kantigo");
      expect(metadata.description).toBe("Hidden beds");
    }
  );

  it("builds share image addresses from APP_URL", async () => {
    const original = process.env.APP_URL;
    process.env.APP_URL = "https://kantigo.example";
    try {
      const { metadata } = await preview(await createCourse({ accessLevel: "published" }));
      expect(metadata.metadataBase?.toString()).toBe("https://kantigo.example/");
    } finally {
      if (original === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = original;
    }
  });

  it.each([
    ["restricted", () => createCourse({ accessLevel: "restricted" })],
    [
      "moderation-removed",
      () => createCourse({ accessLevel: "published", moderationRemovedAt: new Date() }),
    ],
    [
      "trashed",
      async () => {
        const id = await createCourse({ accessLevel: "published" });
        await Course.updateOne({ _id: id }, { deletedAt: new Date() });
        return id;
      },
    ],
    ["missing", async () => new mongoose.Types.ObjectId().toString()],
  ])("reveals nothing about a %s course", async (_name, setup) => {
    const { metadata, everything } = await preview(await setup());

    expect(metadata).toEqual({ title: "Course Not Found" });
    expect(everything).not.toContain("Secret Gardening");
    expect(everything).not.toContain("Hidden beds");
  });
});
