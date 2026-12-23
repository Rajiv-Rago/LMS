import { NextRequest, NextResponse } from "next/server";
import { dbConnect } from "@/lib/db";
import { authenticate, requireCsrf } from "@/lib/auth";
import { Course } from "@/lib/models";
import { captureException } from "@/lib/logger";
import { parsePagination, paginationMeta } from "@/lib/utils/pagination";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import {
  isAutoPurgeEnabled,
  parseCourseTrashDays,
  purgeCourse,
  restoreTrashedCourse,
} from "@/lib/courseTrash";

// GET — list soft-deleted courses
export async function GET(request: NextRequest) {
  try {
    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (user.role !== "admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    await dbConnect();

    const { page, limit, skip } = parsePagination(request);

    const query = { deletedAt: { $ne: null } };
    const options = { includeSoftDeleted: true };

    const [deletedCourses, total] = await Promise.all([
      Course.find(query, null, options)
        .populate("instructor", "name email")
        .sort({ deletedAt: -1 })
        .skip(skip)
        .limit(limit),
      Course.countDocuments(query).setOptions(options),
    ]);

    return NextResponse.json({
      courses: deletedCourses,
      pagination: paginationMeta(total, page, limit),
      autoPurgeEnabled: isAutoPurgeEnabled(),
      retentionDays: parseCourseTrashDays(),
    });
  } catch (error) {
    captureException(error, { operation: "List trash error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

// PATCH — restore a soft-deleted course
export async function PATCH(request: NextRequest) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (user.role !== "admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const body = await request.json().catch(() => null);
    const courseId = body?.courseId;
    if (!courseId || typeof courseId !== "string") {
      return NextResponse.json(
        { error: "courseId is required" },
        { status: 400 }
      );
    }

    const invalidId = validateObjectId(courseId, "Course ID");
    if (invalidId) return invalidId;

    await dbConnect();

    const course = await restoreTrashedCourse(courseId, {
      respectRetention: false,
    });

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    return NextResponse.json({ course });
  } catch (error) {
    captureException(error, { operation: "Restore course error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

// DELETE — permanently delete a soft-deleted course (hard purge)
export async function DELETE(request: NextRequest) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (user.role !== "admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const body = await request.json().catch(() => null);
    const courseId = body?.courseId;
    if (!courseId || typeof courseId !== "string") {
      return NextResponse.json(
        { error: "courseId is required" },
        { status: 400 }
      );
    }

    const invalidId = validateObjectId(courseId, "Course ID");
    if (invalidId) return invalidId;

    await dbConnect();

    const result = await purgeCourse(courseId);
    if (!result.purged) {
      if (result.reason === "too_recent" && result.retryAfter) {
        const retryAfterIso = result.retryAfter.toISOString();
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((result.retryAfter.getTime() - Date.now()) / 1000)
        );
        return NextResponse.json(
          {
            error: `Course was deleted too recently to purge safely while in-flight requests may still be finishing. Retry after ${retryAfterIso}.`,
            retryAfter: retryAfterIso,
          },
          {
            status: 409,
            headers: {
              "Retry-After": String(retryAfterSeconds),
            },
          }
        );
      }
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    return NextResponse.json({ message: "Course permanently deleted" });
  } catch (error) {
    captureException(error, { operation: "Hard delete course error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
