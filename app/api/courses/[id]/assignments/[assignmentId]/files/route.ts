import { NextRequest, NextResponse } from "next/server";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Submission } from "@/lib/models";
import Enrollment from "@/lib/models/Enrollment";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { writeFile, mkdir, unlink } from "fs/promises";
import path from "path";
import { existsSync } from "fs";
import { randomUUID } from "crypto";
import { captureException } from "@/lib/logger";
import { validateFileMagic } from "@/lib/utils/fileMagic";

const UPLOAD_DIR = path.join(process.cwd(), "data", "uploads", "submissions");

function resolveSafeSubmissionFilePath(
  submissionId: string,
  filename: string
): string | null {
  if (
    !filename ||
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0") ||
    path.basename(filename) !== filename
  ) {
    return null;
  }

  const submissionDir = path.resolve(UPLOAD_DIR, submissionId);
  const resolved = path.resolve(submissionDir, filename);
  const relative = path.relative(submissionDir, resolved);
  if (
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative !== filename
  ) {
    return null;
  }

  return resolved;
}

async function ensureUploadDir(submissionId: string): Promise<string> {
  const dir = path.resolve(UPLOAD_DIR, submissionId);
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }
  return dir;
}

function validateFile(
  file: File,
  settings: { maxFileSize: number; allowedFileTypes: string[] }
): string | null {
  if (file.size > settings.maxFileSize) {
    const maxMB = Math.round(settings.maxFileSize / (1024 * 1024));
    return `File too large. Maximum size is ${maxMB}MB`;
  }

  if (settings.allowedFileTypes?.length > 0) {
    const ext = path.extname(file.name).toLowerCase();
    if (!ext || !settings.allowedFileTypes.includes(ext)) {
      return `File type not allowed. Allowed types: ${settings.allowedFileTypes.join(", ")}`;
    }
  }

  return null;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; assignmentId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, assignmentId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidAssignmentId = validateObjectId(assignmentId, "Assignment ID");
    if (invalidAssignmentId) return invalidAssignmentId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const requestedStudentId = new URL(request.url).searchParams.get("studentId");
    if (requestedStudentId && requestedStudentId !== user.userId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    await dbConnect();

    const course = await Course.findById(id);
    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);

    if (!perms.isEnrolled) {
      return NextResponse.json(
        { error: "You must be enrolled to submit files" },
        { status: 403 }
      );
    }

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      course: id,
      assignmentType: "project",
    });

    if (!assignment || (!assignment.isPublished && !perms.canEdit)) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    let submission = await Submission.findOne({
      assignment: assignmentId,
      student: user.userId,
    });

    if (
      submission &&
      (submission.status === "graded" || submission.status === "returned")
    ) {
      return NextResponse.json(
        { error: "Cannot modify graded submission" },
        { status: 400 }
      );
    }

    const currentFileCount = submission?.files?.length || 0;
    const maxFiles = assignment.projectSettings?.maxFiles || 5;

    const formData = await request.formData();
    const rawFiles = formData.getAll("files");
    const files = rawFiles.filter((f): f is File => f instanceof File);

    if (files.length === 0 || files.length !== rawFiles.length) {
      return NextResponse.json(
        { error: "No files provided" },
        { status: 400 }
      );
    }

    if (currentFileCount + files.length > maxFiles) {
      return NextResponse.json(
        { error: `Maximum ${maxFiles} files allowed` },
        { status: 400 }
      );
    }

    const settings = {
      maxFileSize: assignment.projectSettings?.maxFileSize || 10 * 1024 * 1024,
      allowedFileTypes: assignment.projectSettings?.allowedFileTypes || [],
    };

    for (const file of files) {
      const error = validateFile(file, settings);
      if (error) {
        return NextResponse.json({ error }, { status: 400 });
      }
    }

    const preparedFiles: Array<{ file: File; buffer: Buffer }> = [];
    for (const file of files) {
      const bytes = await file.arrayBuffer();
      const buffer = Buffer.from(bytes);
      const magicError = validateFileMagic(buffer, file.name);
      if (magicError) {
        return NextResponse.json({ error: magicError }, { status: 400 });
      }
      preparedFiles.push({ file, buffer });
    }

    if (!submission) {
      submission = await Submission.create({
        assignment: assignmentId,
        student: user.userId,
        status: "draft",
        files: [],
      });
    }

    const submissionId = submission._id.toString();
    await ensureUploadDir(submissionId);

    const uploadedFiles = [];
    for (const { file, buffer } of preparedFiles) {
      const fileId = randomUUID();
      const rawExt = path.extname(file.name).slice(1).toLowerCase();
      const safeExt = /^[a-z0-9]{1,20}$/.test(rawExt) ? rawExt : "";
      const filename = safeExt ? `${fileId}.${safeExt}` : fileId;
      const filepath = resolveSafeSubmissionFilePath(submissionId, filename);
      if (!filepath) {
        return NextResponse.json({ error: "Invalid filename" }, { status: 400 });
      }

      await writeFile(filepath, buffer);

      const uploadedFile = {
        id: fileId,
        filename,
        originalName: file.name,
        url: `/api/files/submissions/${submissionId}/${filename}`,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        uploadedAt: new Date(),
      };

      uploadedFiles.push(uploadedFile);
    }

    submission.files = submission.files || [];
    submission.files.push(...uploadedFiles);
    await submission.save();

    return NextResponse.json({
      files: uploadedFiles,
      totalFiles: submission.files.length,
    });
  } catch (error) {
    captureException(error, { operation: "File upload error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; assignmentId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, assignmentId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidAssignmentId = validateObjectId(assignmentId, "Assignment ID");
    if (invalidAssignmentId) return invalidAssignmentId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const url = new URL(request.url);
    const fileId = url.searchParams.get("fileId");
    const requestedStudentId = url.searchParams.get("studentId");

    if (requestedStudentId && requestedStudentId !== user.userId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    if (!fileId) {
      return NextResponse.json(
        { error: "fileId is required" },
        { status: 400 }
      );
    }

    await dbConnect();

    const course = await Course.findById(id);
    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);

    if (!perms.isEnrolled) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      course: id,
    });

    if (!assignment || (!assignment.isPublished && !perms.canEdit)) {
      return NextResponse.json(
        { error: "Assignment not found" },
        { status: 404 }
      );
    }

    const submission = await Submission.findOne({
      assignment: assignmentId,
      student: user.userId,
    });

    if (!submission) {
      return NextResponse.json(
        { error: "Submission not found" },
        { status: 404 }
      );
    }

    if (submission.status === "graded" || submission.status === "returned") {
      return NextResponse.json(
        { error: "Cannot modify graded submission" },
        { status: 400 }
      );
    }

    const fileIndex = submission.files?.findIndex((f) => f.id === fileId) ?? -1;
    if (fileIndex === -1) {
      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }

    const file = submission.files![fileIndex];
    const filepath = resolveSafeSubmissionFilePath(
      submission._id.toString(),
      file.filename
    );
    if (!filepath) {
      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }

    try {
      await unlink(filepath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    submission.files!.splice(fileIndex, 1);
    await submission.save();

    return NextResponse.json({
      message: "File deleted successfully",
      totalFiles: submission.files!.length,
    });
  } catch (error) {
    captureException(error, { operation: "File delete error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; assignmentId: string }> }
) {
  try {
    const { id, assignmentId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidAssignmentId = validateObjectId(assignmentId, "Assignment ID");
    if (invalidAssignmentId) return invalidAssignmentId;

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

    if (!perms.canEdit && !perms.isEnrolled) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      course: id,
    });

    if (!assignment || (!assignment.isPublished && !perms.canEdit)) {
      return NextResponse.json(
        { error: "Assignment not found" },
        { status: 404 }
      );
    }

    const url = new URL(request.url);
    const requestedStudentId = url.searchParams.get("studentId");

    if (requestedStudentId && !perms.canEdit && requestedStudentId !== user.userId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const studentId = requestedStudentId || user.userId;

    if (requestedStudentId) {
      const invalidStudentId = validateObjectId(studentId, "Student ID");
      if (invalidStudentId) return invalidStudentId;
    }

    if (studentId !== user.userId) {
      const isStudentEnrolled = await Enrollment.isEnrolled(id, studentId);
      if (!isStudentEnrolled) {
        return NextResponse.json(
          { error: "Student not enrolled in this course" },
          { status: 403 }
        );
      }
    }

    const submission = await Submission.findOne({
      assignment: assignmentId,
      student: studentId,
    });

    return NextResponse.json({
      files: submission?.files || [],
      totalFiles: submission?.files?.length || 0,
    });
  } catch (error) {
    captureException(error, { operation: "Get files error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
