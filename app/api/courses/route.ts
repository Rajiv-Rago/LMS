import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course } from "@/lib/models";
import Enrollment from "@/lib/models/Enrollment";
import { authenticate, requireCsrf } from "@/lib/auth";
import { captureException } from "@/lib/logger";
import * as cache from "@/lib/cache";
import { parsePagination, paginationMeta } from "@/lib/utils/pagination";
import { httpUrl } from "@/lib/validation/commonSchemas";

const createCourseSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(5000),
  coverImage: httpUrl.optional(),
  isPublished: z.boolean().optional(),
});

function resolveId(field: unknown): string {
  if (field && typeof field === "object" && "_id" in field) {
    return String((field as { _id: unknown })._id);
  }
  return String(field);
}

export async function GET(request: NextRequest) {
  try {
    const user = await authenticate(request);
    const { searchParams } = new URL(request.url);
    const isCatalog = searchParams.get("catalog") === "true";
    const defaultLimit = isCatalog ? 12 : 10;
    const { page, limit, skip } = parsePagination(request, { limit: defaultLimit });
    const search = searchParams.get("search")?.slice(0, 200) || null;

    await dbConnect();

    const enrolledCourseIds = user
      ? await Enrollment.find({ student: user.userId }).distinct("course")
      : [];
    const enrolledCourseIdSet = new Set(
      enrolledCourseIds.map((courseId) => courseId.toString())
    );

    let query: Record<string, unknown> = {};
    let sort: Record<string, 1 | -1> = { createdAt: -1, _id: -1 };

    if (isCatalog) {
      query.accessLevel = "published";
      query.moderationRemovedAt = null;
      sort = { enrolledCount: -1, createdAt: -1, _id: -1 };

      if (user) {
        query.instructor = { $ne: user.userId };
        query.owner = { $ne: user.userId };
        if (enrolledCourseIds.length > 0) {
          query._id = { $nin: enrolledCourseIds };
        }
      }
    } else if (user) {
      if (user.role === "admin") {
        // Admin sees all courses
      } else {
        const enrolled = searchParams.get("enrolled") === "true";
        if (enrolled) {
          query = { _id: { $in: enrolledCourseIds } };
        } else {
          query = {
            $or: [
              { instructor: user.userId },
              { owner: user.userId },
              { _id: { $in: enrolledCourseIds } },
              { sharedWith: user.userId },
              { accessLevel: { $in: ["published"] }, owner: { $exists: false }, moderationRemovedAt: null },
            ],
          };
        }
      }
    } else {
      query = { accessLevel: { $in: ["published"] }, moderationRemovedAt: null };
    }

    if (search) {
      query.$text = { $search: search };
    }

    const isPublicListing = !user && !search && !isCatalog;
    const isCatalogListing = isCatalog && !user && !search;
    const cacheKey = isPublicListing
      ? `courses:published:p${page}:l${limit}`
      : isCatalogListing
        ? `catalog:published:p${page}:l${limit}`
        : null;

    if (cacheKey) {
      const cached = cache.get<{ courses: unknown[]; pagination: unknown }>(cacheKey);
      if (cached) {
        return NextResponse.json(cached);
      }
    }

    // The soft-delete hook only covers find queries
    const total = await Course.countDocuments({ ...query, deletedAt: null });
    const courses = await Course.find(query)
      .populate("instructor", "name email")
      .populate({
        path: "modules",
        select: "title order isPublished",
        populate: {
          path: "lessons",
          model: "Lesson",
          select: "title order isPublished",
        },
      })
      .sort(sort)
      .skip(skip)
      .limit(limit);

    const serializedCourses = courses.map((course) => {
      const isEditor =
        !!user &&
        (user.role === "admin" ||
          resolveId(course.instructor) === user.userId ||
          (course.owner != null && resolveId(course.owner) === user.userId));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const courseObj: any = course.toObject();
      courseObj.isEnrolled = enrolledCourseIdSet.has(course._id.toString());

      if (Array.isArray(courseObj.modules)) {
        const visibleModules = isEditor
          ? courseObj.modules.filter(Boolean)
          : courseObj.modules.filter(
              (m: { isPublished?: boolean } | null) => m && m.isPublished
            );

        courseObj.modules = visibleModules.map(
          (m: {
            _id: unknown;
            title: string;
            order: number;
            lessons?: Array<{
              _id: unknown;
              title: string;
              order: number;
              isPublished?: boolean;
            } | null>;
          }) => {
            const rawLessons = Array.isArray(m.lessons) ? m.lessons : [];
            const visibleLessons = isEditor
              ? rawLessons.filter(Boolean)
              : rawLessons.filter((l) => l && l.isPublished);
            return {
              _id: m._id,
              title: m.title,
              order: m.order,
              lessons: visibleLessons.map((l) => ({
                _id: l!._id,
                title: l!.title,
                order: l!.order,
              })),
            };
          }
        );
      }

      if (!isEditor) {
        if (courseObj.instructor && typeof courseObj.instructor === "object") {
          delete courseObj.instructor.email;
        }
        delete courseObj.enrolledStudents;
        delete courseObj.sharedWith;
        delete courseObj.syllabusPrompt;
        delete courseObj.learnerProfile;
      }

      return courseObj;
    });

    const responseData = {
      courses: serializedCourses,
      pagination: paginationMeta(total, page, limit),
    };

    if (cacheKey) {
      cache.set(cacheKey, responseData, 30);
    }

    return NextResponse.json(responseData);
  } catch (error) {
    captureException(error, { operation: "Get courses error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const validation = createCourseSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    await dbConnect();

    const courseData: Record<string, unknown> = {
      ...validation.data,
      instructor: user.userId,
      owner: user.userId,
    };

    const course = await Course.create(courseData);

    await course.populate("instructor", "name email");

    return NextResponse.json({ course }, { status: 201 });
  } catch (error) {
    captureException(error, { operation: "Create course error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
