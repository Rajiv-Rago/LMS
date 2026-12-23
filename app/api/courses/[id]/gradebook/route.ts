import { NextRequest, NextResponse } from "next/server";
import type { Types } from "mongoose";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Submission } from "@/lib/models";
import Enrollment from "@/lib/models/Enrollment";
import { authenticate } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { captureException } from "@/lib/logger";
import { parsePagination, paginationMeta } from "@/lib/utils/pagination";

interface GradebookEntry {
  student: {
    _id: string;
    name: string;
    email: string;
  };
  grades: {
    assignmentId: string;
    grade: number | null;
    status: string;
    submittedAt: Date | null;
  }[];
  totalPoints: number;
  earnedPoints: number;
  percentage: number;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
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

    const { page, limit, skip } = parsePagination(request);

    const totalStudents = await Enrollment.getEnrollmentCount(id);

    const enrollments = await Enrollment.find({ course: id })
      .populate("student", "name email")
      .sort({ enrolledAt: 1 })
      .skip(skip)
      .limit(limit);

    const assignments = await Assignment.find({
      course: id,
      isPublished: true,
    }).sort({ dueDate: 1 });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pagedStudents = enrollments.map((e: any) => e.student).filter(Boolean);

    const studentIds = pagedStudents.map((s: { _id: Types.ObjectId }) => s._id);
    const submissions = await Submission.find({
      assignment: { $in: assignments.map((a) => a._id) },
      student: { $in: studentIds },
    });

    const submissionMap = new Map<string, typeof submissions[0]>();
    submissions.forEach((sub) => {
      const key = `${sub.student.toString()}-${sub.assignment.toString()}`;
      submissionMap.set(key, sub);
    });

    const totalPossiblePoints = assignments.reduce((sum, a) => sum + a.points, 0);

    const gradebook: GradebookEntry[] = pagedStudents.map(
      (student: { _id: { toString: () => string }; name: string; email: string }) => {
        const grades = assignments.map((assignment) => {
          const key = `${student._id.toString()}-${assignment._id.toString()}`;
          const submission = submissionMap.get(key);

          return {
            assignmentId: assignment._id.toString(),
            grade: submission?.grade ?? null,
            status: submission?.status || "not_submitted",
            submittedAt: submission?.submittedAt || null,
          };
        });

        const earnedPoints = grades.reduce((sum, g) => sum + (g.grade || 0), 0);

        return {
          student: {
            _id: student._id.toString(),
            name: student.name,
            email: student.email,
          },
          grades,
          totalPoints: totalPossiblePoints,
          earnedPoints,
          percentage:
            totalPossiblePoints > 0
              ? Math.round((earnedPoints / totalPossiblePoints) * 100)
              : 0,
        };
      }
    );

    return NextResponse.json({
      assignments: assignments.map((a) => ({
        _id: a._id,
        title: a.title,
        points: a.points,
        dueDate: a.dueDate,
        assignmentType: a.assignmentType || "standard",
      })),
      gradebook,
      pagination: paginationMeta(totalStudents, page, limit),
      summary: {
        totalStudents,
        totalAssignments: assignments.length,
        totalPossiblePoints,
      },
    });
  } catch (error) {
    captureException(error, { operation: "Get gradebook error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
