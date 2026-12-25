import { NextRequest, NextResponse } from "next/server";
import { dbConnect } from "@/lib/db";
import { authenticate } from "@/lib/auth";
import {
  User,
  Course,
  Assignment,
  Submission,
  AIChatSession,
  LessonProgress,
} from "@/lib/models";
import Enrollment from "@/lib/models/Enrollment";
import { sanitizeSubmissionForViewer } from "@/lib/utils/quizGrader";
import { captureException } from "@/lib/logger";

export async function GET(request: NextRequest) {
  try {
    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();

    const enrolledCourseIds = await Enrollment.find({ student: user.userId }).distinct("course");

    const [profile, enrolledCourses, ownedCourses, submissions, chatSessions, lessonProgress] =
      await Promise.all([
        User.findById(user.userId).select("-password -resetPasswordToken -resetPasswordExpires"),
        Course.find({ _id: { $in: enrolledCourseIds } }).select("title description createdAt"),
        Course.find({ instructor: user.userId }).select("title description createdAt"),
        Submission.find({ student: user.userId }),
        AIChatSession.find({ user: user.userId }).select("title messages createdAt"),
        LessonProgress.find({ user: user.userId })
          .select("-_id course lesson completedAt lastVisitedAt")
          .lean(),
      ]);

    const assignmentIds = [
      ...new Set(submissions.map((s) => s.assignment.toString())),
    ];
    const assignments = assignmentIds.length
      ? await Assignment.find({ _id: { $in: assignmentIds } })
          .setOptions({ includeSoftDeleted: true })
          .select("title assignmentType points questions.points quizSettings course isPublished deletedAt")
      : [];
    const assignmentMap = new Map(
      assignments.map((a) => [a._id.toString(), a])
    );

    const editableCourseIds = new Set<string>();
    if (user.role !== "admin" && assignments.length > 0) {
      const courseIds = [
        ...new Set(assignments.map((a) => a.course.toString())),
      ];
      const editableCourses = await Course.find({
        _id: { $in: courseIds },
        $or: [{ instructor: user.userId }, { owner: user.userId }],
      })
        .setOptions({ includeSoftDeleted: true })
        .select("_id");
      editableCourses.forEach((c) => editableCourseIds.add(c._id.toString()));
    }

    const exportedSubmissions = submissions.map((s) => {
      const assignment = assignmentMap.get(s.assignment.toString());
      const canEdit =
        user.role === "admin" ||
        (assignment ? editableCourseIds.has(assignment.course.toString()) : false);
      const sanitized = sanitizeSubmissionForViewer(s, assignment, canEdit);
      const subObj =
        typeof (sanitized as { toObject?: () => Record<string, unknown> }).toObject === "function"
          ? (sanitized as { toObject: () => Record<string, unknown> }).toObject()
          : sanitized;

      return {
        ...subObj,
        assignment:
          assignment && !assignment.deletedAt
            ? { _id: assignment._id, title: assignment.title }
            : null,
      };
    });

    const exportData = {
      exportedAt: new Date().toISOString(),
      profile: profile?.toObject(),
      enrollments: enrolledCourses.map((c) => c.toObject()),
      ownedCourses: ownedCourses.map((c) => c.toObject()),
      submissions: exportedSubmissions,
      chatSessions: chatSessions.map((s) => s.toObject()),
      lessonProgress,
    };

    const json = JSON.stringify(exportData, null, 2);

    return new NextResponse(json, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="user-data-export-${user.userId}.json"`,
      },
    });
  } catch (error) {
    captureException(error, { operation: "Export user data error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
