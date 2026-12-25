import { NextRequest, NextResponse } from "next/server";
import type { Types } from "mongoose";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Submission } from "@/lib/models";
import Enrollment from "@/lib/models/Enrollment";
import { authenticate } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import {
  displayedGrade,
  expiredAttempt,
  finalizeExpiredQuiz,
} from "@/lib/utils/quizGrader";
import { captureException } from "@/lib/logger";
import { publishedForLearnersFilter } from "@/lib/utils/quizAvailability";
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

    const course = await Course.findById(
      id,
      "instructor owner sharedWith accessLevel moderationRemovedAt"
    );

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
      .sort({ enrolledAt: 1, _id: 1 })
      .skip(skip)
      .limit(limit);

    const assignments = await Assignment.find(
      {
        course: id,
        ...publishedForLearnersFilter(),
      },
      "title points dueDate assignmentType quizSettings.timeLimit questions.id questions.correctAnswer questions.points"
    ).sort({ dueDate: 1 });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pagedStudents = enrollments.map((e: any) => e.student).filter(Boolean);

    const studentIds = pagedStudents.map((s: { _id: Types.ObjectId }) => s._id);
    const filter = {
      assignment: { $in: assignments.map((a) => a._id) },
      student: { $in: studentIds },
    };
    const fields =
      "student assignment grade gradeScaled gradedBy status submittedAt bestScore";
    const submissions =
      assignments.length && studentIds.length
        ? await Submission.find(
            filter,
            `${fields} quizAttempts.startedAt quizAttempts.completedAt quizAttempts.score quizAttempts.totalPoints`
          )
        : [];

    const submissionMap = new Map<string, (typeof submissions)[number]>();
    const quizzes = new Map(
      assignments
        .filter((a) => a.assignmentType === "quiz")
        .map((a) => [a._id.toString(), a])
    );
    const expiredIds = [];
    for (const sub of submissions) {
      const quiz = quizzes.get(sub.assignment.toString());
      if (quiz && expiredAttempt(sub, quiz)) {
        expiredIds.push(sub._id);
      } else {
        const key = `${sub.student.toString()}-${sub.assignment.toString()}`;
        submissionMap.set(key, sub);
      }
    }

    // Reload complete, versioned attempt histories only for expired quiz candidates.
    const expired = expiredIds.length
      ? await Submission.find(
          { ...filter, _id: { $in: expiredIds } },
          `${fields} quizAttempts __v`
        )
      : [];
    for (const sub of expired) {
      const quiz = quizzes.get(sub.assignment.toString());
      const finalized = quiz
        ? await finalizeExpiredQuiz(sub, quiz, () =>
            Submission.findOne(
              { ...filter, _id: sub._id },
              `${fields} quizAttempts __v`
            )
          )
        : sub;
      const key = `${finalized.student.toString()}-${finalized.assignment.toString()}`;
      submissionMap.set(key, finalized);
    }

    const totalPossiblePoints = assignments.reduce((sum, a) => sum + a.points, 0);

    const gradebook: GradebookEntry[] = pagedStudents.map(
      (student: { _id: { toString: () => string }; name: string; email: string }) => {
        const grades = assignments.map((assignment) => {
          const key = `${student._id.toString()}-${assignment._id.toString()}`;
          const submission = submissionMap.get(key);

          return {
            assignmentId: assignment._id.toString(),
            grade: submission
              ? (displayedGrade(submission, assignment) ?? null)
              : null,
            status: submission?.status || "not_submitted",
            submittedAt: submission?.submittedAt || null,
          };
        });

        const earnedPoints =
          Math.round(
            grades.reduce((sum, g) => sum + (g.grade || 0), 0) * 100
          ) / 100;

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
