import { NextRequest, NextResponse } from "next/server";
import { dbConnect } from "@/lib/db";
import { Course, Enrollment, LessonProgress } from "@/lib/models";
import { authenticate } from "@/lib/auth";
import { captureException } from "@/lib/logger";
import { parsePagination, paginationMeta } from "@/lib/utils/pagination";
import { computeCourseProgress } from "@/lib/courseProgress";
import { loadCourseOutlines } from "@/lib/loadCourseProgress";

/** Courses the signed-in user created or joined, most recently visited first. */
export async function GET(request: NextRequest) {
  try {
    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { page, limit, skip } = parsePagination(request, { limit: 10 });

    await dbConnect();

    // Enrolled users can view a course at any access level, so membership is
    // also the permission check (see getCoursePermissions).
    const enrolledIds = await Enrollment.find({ student: user.userId }).distinct("course");
    const mine = await Course.find({
      $or: [
        { owner: user.userId },
        { instructor: user.userId },
        { _id: { $in: enrolledIds } },
      ],
    })
      .select("createdAt instructor owner")
      .lean();

    const records = await LessonProgress.find({
      user: user.userId,
      course: { $in: mine.map((c) => c._id) },
    }).lean();
    const recordsByCourse = new Map<string, typeof records>();
    const lastVisit = new Map<string, number>();
    for (const record of records) {
      const key = record.course.toString();
      if (!recordsByCourse.has(key)) recordsByCourse.set(key, []);
      recordsByCourse.get(key)!.push(record);
      lastVisit.set(
        key,
        Math.max(lastVisit.get(key) ?? 0, record.lastVisitedAt?.getTime() ?? 0)
      );
    }

    const createdIds = new Set(
      mine
        .filter((c) => [c.instructor, c.owner].some((id) => String(id) === user.userId))
        .map((c) => c._id.toString())
    );

    const visitedAt = (id: { toString(): string }) => lastVisit.get(id.toString()) ?? 0;
    const pageIds = mine
      .sort(
        (a, b) =>
          visitedAt(b._id) - visitedAt(a._id) ||
          b.createdAt.getTime() - a.createdAt.getTime() ||
          b._id.toString().localeCompare(a._id.toString())
      )
      .slice(skip, skip + limit)
      .map((c) => c._id);

    const [found, outlines] = await Promise.all([
      Course.find({ _id: { $in: pageIds } })
        .select("title description instructor syllabusStatus")
        .populate<{ instructor: { _id: unknown; name: string } | null }>("instructor", "name"),
      loadCourseOutlines(pageIds),
    ]);
    const foundById = new Map(found.map((c) => [c._id.toString(), c]));

    const courses = pageIds.flatMap((pageId) => {
      const id = pageId.toString();
      const course = foundById.get(id);
      if (!course) return [];

      const created = createdIds.has(id);
      const outline = outlines.get(id) ?? [];
      // Someone who joined must not learn about drafts, even from a count
      const visible = created
        ? outline
        : outline
            .filter((m) => m.isPublished)
            .map((m) => ({ ...m, lessons: m.lessons.filter((l) => l.isPublished) }));
      const { completedCount, totalCount, percent, isComplete, continueLesson, lastVisitedAt } =
        computeCourseProgress(outline, recordsByCourse.get(id) ?? []);

      return {
        _id: id,
        title: course.title,
        description: course.description,
        relation: created ? "created" : "joined",
        // A deleted account is not populated
        instructor: { name: course.instructor?.name ?? "Deleted User" },
        moduleCount: visible.length,
        lessonCount: visible.reduce((sum, m) => sum + m.lessons.length, 0),
        ...(course.syllabusStatus && { syllabusStatus: course.syllabusStatus }),
        progress: {
          completedCount,
          totalCount,
          percent,
          isComplete,
          continueLesson,
          lastVisitedAt,
        },
      };
    });

    return NextResponse.json({
      courses,
      pagination: paginationMeta(mine.length, page, limit),
    });
  } catch (error) {
    captureException(error, { operation: "Get learning courses error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
