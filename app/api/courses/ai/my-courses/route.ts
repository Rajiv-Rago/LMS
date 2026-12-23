import { NextRequest, NextResponse } from "next/server";
import { dbConnect } from "@/lib/db";
import { Course } from "@/lib/models";
import { authenticate } from "@/lib/auth";
import { captureException } from "@/lib/logger";
import { parsePagination, paginationMeta } from "@/lib/utils/pagination";
import { applyEffectiveLessonStatus } from "@/lib/utils/lessonGeneration";

export async function GET(request: NextRequest) {
  try {
    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const { page, limit, skip } = parsePagination(request, { limit: 10 });
    const status = searchParams.get("status");

    await dbConnect();

    const query: Record<string, unknown> = {
      owner: user.userId,
    };

    if (status) {
      query.syllabusStatus = status;
    }

    const total = await Course.countDocuments({ ...query, deletedAt: null });
    const courses = await Course.find(query)
      .populate("owner", "name")
      .populate("instructor", "name")
      .populate({
        path: "modules",
        populate: {
          path: "lessons",
          model: "Lesson",
          select: "title generationStatus order content updatedAt",
        },
        select: "title contentStatus order",
      })
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit);

    const normalizedCourses = courses.map((course) => {
      const courseObj = course.toJSON();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const mod of (courseObj.modules ?? []) as any[]) {
        applyEffectiveLessonStatus(mod?.lessons);
        // Loaded only to resolve the status; not part of this listing.
        for (const lesson of mod?.lessons ?? []) {
          delete lesson.content;
          delete lesson.updatedAt;
        }
      }
      return courseObj;
    });

    return NextResponse.json({
      courses: normalizedCourses,
      pagination: paginationMeta(total, page, limit),
    });
  } catch (error) {
    captureException(error, { operation: "Get my AI courses error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
