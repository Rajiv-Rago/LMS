import { NextRequest, NextResponse } from "next/server";
import { dbConnect } from "@/lib/db";
import { Course, User } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import type { SubscriptionTier } from "@/lib/auth/types";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { captureException } from "@/lib/logger";
import {
  checkOwnedCourseLimit,
  getPurgeDate,
  getRestorableAfterDate,
  isAutoPurgeEnabled,
  parseCourseTrashDays,
  PURGING_SENTINEL,
  restoreTrashedCourse,
} from "@/lib/courseTrash";

// GET — list soft-deleted courses the authenticated user can edit
export async function GET(request: NextRequest) {
  try {
    const user = await authenticate(request);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();

    const scope =
      user.role === "admin"
        ? {}
        : {
            $or: [{ instructor: user.userId }, { owner: user.userId }],
          };

    const autoPurgeEnabled = isAutoPurgeEnabled();
    const retentionDays = parseCourseTrashDays();
    const minDeletedAt = getRestorableAfterDate({
      respectRetention: true,
      retentionDays,
    });

    const deletedCourses = await Course.find(
      {
        ...scope,
        deletedAt: { $gt: minDeletedAt },
      },
      "title description deletedAt instructor owner",
      { includeSoftDeleted: true }
    )
      .populate("instructor", "name")
      .sort(autoPurgeEnabled ? { deletedAt: 1 } : { deletedAt: -1 })
      .lean();

    const courses = deletedCourses.map((course) => ({
      _id: course._id,
      title: course.title,
      description: course.description,
      deletedAt: course.deletedAt,
      instructor: course.instructor,
      owner: course.owner,
      ...(autoPurgeEnabled && course.deletedAt
        ? { purgeAt: getPurgeDate(new Date(course.deletedAt), retentionDays) }
        : {}),
    }));

    return NextResponse.json({
      courses,
      autoPurgeEnabled,
      retentionDays,
    });
  } catch (error) {
    captureException(error, { operation: "List course trash error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

// PATCH — restore a soft-deleted course the authenticated user can edit
export async function PATCH(request: NextRequest) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const user = await authenticate(request);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let courseId = request.nextUrl.searchParams.get("id");
    if (!courseId) {
      const body = await request.json().catch(() => null);
      if (body && typeof body.courseId === "string") {
        courseId = body.courseId;
      }
    }

    if (!courseId) {
      return NextResponse.json(
        { error: "Course ID is required" },
        { status: 400 }
      );
    }

    const invalidId = validateObjectId(courseId, "Course ID");
    if (invalidId) return invalidId;

    await dbConnect();

    const course = await Course.findOne(
      { _id: courseId, deletedAt: { $gt: PURGING_SENTINEL } },
      null,
      { includeSoftDeleted: true }
    );

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);
    if (!perms.canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // Non-admins restoring a course that counts toward the owned-course limit
    // must stay within the same limit enforced by course generation.
    let enforcedLimit: number | null = null;
    if (user.role !== "admin" && course.owner) {
      let ownerTier: SubscriptionTier = user.subscriptionTier;
      if (course.owner.toString() !== user.userId) {
        const ownerDoc = await User.findById(course.owner)
          .select("role subscriptionTier")
          .lean();
        ownerTier =
          ownerDoc?.role === "admin"
            ? "admin"
            : ownerDoc?.subscriptionTier ?? "free";
      }

      const limitCheck = await checkOwnedCourseLimit(
        course.owner,
        ownerTier,
        "restore"
      );
      if (!limitCheck.allowed) {
        return NextResponse.json(
          { error: limitCheck.error },
          { status: 409 }
        );
      }
      if (Number.isFinite(limitCheck.limit)) {
        enforcedLimit = limitCheck.limit;
      }
    }

    const previousDeletedAt = course.deletedAt;
    const restored = await restoreTrashedCourse(courseId, {
      respectRetention: true,
    });

    if (!restored) {
      return NextResponse.json(
        { error: "Course is no longer available to restore" },
        { status: 404 }
      );
    }

    if (enforcedLimit !== null && course.owner) {
      const activeCount = await Course.countDocuments({
        owner: course.owner,
        deletedAt: null,
      });
      if (activeCount > enforcedLimit) {
        await Course.updateOne(
          { _id: course._id, deletedAt: null },
          { $set: { deletedAt: previousDeletedAt } }
        );
        return NextResponse.json(
          {
            error: `You've reached the maximum of ${enforcedLimit} courses. Delete another course before restoring this one.`,
          },
          { status: 409 }
        );
      }
    }

    return NextResponse.json({
      message: "Course restored",
      course: restored,
    });
  } catch (error) {
    captureException(error, { operation: "Restore course from trash error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
