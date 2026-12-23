import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course } from "@/lib/models";
import Enrollment from "@/lib/models/Enrollment";
import { authenticate, requireCsrf, requireVerifiedEmail } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { captureException } from "@/lib/logger";
import * as cache from "@/lib/cache";
import { getPurgeDate, isAutoPurgeEnabled } from "@/lib/courseTrash";
import { httpUrl } from "@/lib/validation/commonSchemas";

const updateCourseSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(5000).optional(),
  coverImage: httpUrl.optional().nullable(),
  isPublished: z.boolean().optional(),
  accessLevel: z.enum(["restricted", "unlisted", "published"]).optional(),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;

    const user = await authenticate(request);

    await dbConnect();

    const course = await Course.findById(id);

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);

    if (!perms.canView) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    await course.populate("instructor", perms.canEdit ? "name email" : "name");

    if (perms.canEdit) {
      await course.populate(
        "modules",
        "title description order isPublished lessons"
      );
    } else {
      await course.populate({
        path: "modules",
        match: { isPublished: true },
        select: "title description order isPublished lessons",
        populate: {
          path: "lessons",
          model: "Lesson",
          match: { isPublished: true },
          select: "_id",
        },
      });
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const courseObj: any = course.toObject();
    delete courseObj.enrolledStudents;
    if (!perms.canEdit) {
      delete courseObj.sharedWith;
      delete courseObj.syllabusPrompt;
      delete courseObj.learnerProfile;
      if (Array.isArray(courseObj.modules)) {
        courseObj.modules = courseObj.modules
          .filter(Boolean)
          .map((m: { lessons?: Array<{ _id: unknown } | null> }) => ({
            ...m,
            lessons: Array.isArray(m.lessons)
              ? m.lessons.filter(Boolean).map((l) => l!._id)
              : [],
          }));
      }
    }

    const enrolledCount = await Enrollment.getEnrollmentCount(course._id);
    courseObj.enrolledCount = enrolledCount;

    return NextResponse.json({
      course: courseObj,
      permissions: {
        canEdit: perms.canEdit,
        canEnroll:
          !perms.isInstructor &&
          !perms.isEnrolled &&
          course.accessLevel !== "restricted" &&
          !course.moderationRemovedAt,
        isEnrolled: perms.isEnrolled,
        isInstructor: perms.isInstructor,
        isSharedWith: perms.isSharedWith,
      },
    });
  } catch (error) {
    captureException(error, { operation: "Get course error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const validation = updateCourseSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    await dbConnect();

    const course = await Course.findById(id);

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);

    if (!perms.canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const { title, description, coverImage, isPublished, accessLevel } = validation.data;

    // Only publishing requires a verified email; unpublishing and other edits don't
    const wantsPublish =
      accessLevel === "published" ||
      (accessLevel === undefined && isPublished === true);
    if (wantsPublish && course.accessLevel !== "published") {
      const verifyError = requireVerifiedEmail(user);
      if (verifyError) return verifyError;
    }

    if (title !== undefined) course.title = title;
    if (description !== undefined) course.description = description;
    if (coverImage !== undefined) course.coverImage = coverImage ?? undefined;
    if (accessLevel !== undefined) {
      course.accessLevel = accessLevel;
    } else if (isPublished !== undefined) {
      course.accessLevel = isPublished ? "published" : "restricted";
    }
    await course.save();

    await course.populate("instructor", "name email");

    cache.invalidate(`course:${id}`);
    cache.invalidatePrefix("courses:published");
    cache.invalidatePrefix("catalog:published");

    return NextResponse.json({ course });
  } catch (error) {
    captureException(error, { operation: "Update course error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();

    const course = await Course.findById(id);

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);

    if (!perms.canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const deletedAt = new Date();
    const updated = await Course.findOneAndUpdate(
      { _id: id, deletedAt: null },
      { $set: { deletedAt } },
      { returnDocument: "after" }
    );

    if (!updated) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    cache.invalidate(`course:${id}`);
    cache.invalidatePrefix("courses:published");
    cache.invalidatePrefix("catalog:published");

    const autoPurgeEnabled = isAutoPurgeEnabled();
    return NextResponse.json({
      message: "Course deleted successfully",
      deletedAt,
      autoPurgeEnabled,
      ...(autoPurgeEnabled ? { purgeAt: getPurgeDate(deletedAt) } : {}),
    });
  } catch (error) {
    captureException(error, { operation: "Delete course error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
