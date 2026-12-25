import { NextRequest, NextResponse } from "next/server";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Submission } from "@/lib/models";
import type { ISubmission } from "@/lib/models/Submission";
import Enrollment from "@/lib/models/Enrollment";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import path from "path";
import { randomUUID } from "crypto";
import { maxUploadBytes } from "@/lib/uploadLimits";
import { formatSizeLimit } from "@/lib/utils/fileSize";
import { captureException } from "@/lib/logger";
import { isPublishedForLearners } from "@/lib/utils/quizAvailability";
import { validateFileMagic } from "@/lib/utils/fileMagic";
import {
  getStorage,
  getUploadStorage,
  StorageConfigurationError,
  type FileStorage,
} from "@/lib/storage";
import {
  buildSubmissionFileKey,
  buildSubmissionFileUrl,
  cleanupUploadedFiles,
  deleteSubmissionFiles,
  isSafeFilename,
} from "@/lib/submissionFiles";

function getImmutableSubmissionError(status: string): string {
  if (status === "graded" || status === "returned") {
    return "Cannot modify graded submission";
  }
  if (status === "submitted") {
    return "Cannot modify submitted project";
  }
  return "Cannot modify submission";
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 11000
  );
}

async function ensureDraftSubmission(assignmentId: string, studentId: string) {
  try {
    return await Submission.findOneAndUpdate(
      {
        assignment: assignmentId,
        student: studentId,
        deletedAt: null,
      },
      {
        $setOnInsert: {
          assignment: assignmentId,
          student: studentId,
          status: "draft",
          files: [],
          deletedAt: null,
        },
      },
      { upsert: true, returnDocument: "after" }
    );
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      return Submission.findOne({
        assignment: assignmentId,
        student: studentId,
      });
    }
    throw error;
  }
}

function validateFile(
  file: File,
  settings: { maxFileSize: number; allowedFileTypes: string[] }
): string | null {
  if (file.size > settings.maxFileSize) {
    return `File too large. Maximum size is ${formatSizeLimit(settings.maxFileSize)}`;
  }

  if (settings.allowedFileTypes?.length > 0) {
    const ext = path.extname(file.name).toLowerCase();
    if (!ext || !settings.allowedFileTypes.includes(ext)) {
      return `File type not allowed. Allowed types: ${settings.allowedFileTypes.join(", ")}`;
    }
  }

  return null;
}

/**
 * Removes a submission, and then its files, if its assignment no longer exists.
 * Anything uncertain leaves both in place.
 */
async function discardIfAssignmentDeleted(
  assignmentId: string,
  submissionId: string
): Promise<boolean> {
  try {
    // A trashed assignment can be restored, so only a removed one counts
    const exists = await Assignment.exists({ _id: assignmentId }).setOptions({
      includeSoftDeleted: true,
    });
    if (exists) return false;
    await Submission.deleteOne({ _id: submissionId });
  } catch (error) {
    captureException(error, {
      operation: "Discard orphaned submission",
      assignmentId,
      submissionId,
    });
    return false;
  }

  try {
    await deleteSubmissionFiles([submissionId]);
  } catch (error) {
    captureException(error, {
      operation: "Discard orphaned submission files",
      assignmentId,
      submissionId,
    });
  }
  return true;
}

async function storeAndAttach({
  submission,
  assignmentId,
  studentId,
  preparedFiles,
  maxFiles,
  storage,
}: {
  submission: ISubmission;
  assignmentId: string;
  studentId: string;
  preparedFiles: Array<{ file: File; buffer: Buffer }>;
  maxFiles: number;
  storage: FileStorage;
}): Promise<NextResponse> {
    if (submission.status !== "draft") {
      return NextResponse.json(
        { error: getImmutableSubmissionError(submission.status) },
        { status: 400 }
      );
    }

    if ((submission.files?.length || 0) + preparedFiles.length > maxFiles) {
      return NextResponse.json(
        { error: `Maximum ${maxFiles} files allowed` },
        { status: 400 }
      );
    }

    const submissionId = submission._id.toString();
    const uploadedKeys: string[] = [];
    const uploadedFiles = [];

    try {
      for (const { file, buffer } of preparedFiles) {
        const fileId = randomUUID();
        const rawExt = path.extname(file.name).slice(1).toLowerCase();
        const safeExt = /^[a-z0-9]{1,20}$/.test(rawExt) ? rawExt : "";
        const filename = safeExt ? `${fileId}.${safeExt}` : fileId;
        const key = buildSubmissionFileKey(submissionId, filename);
        const mimeType = file.type || "application/octet-stream";

        // Tracked first: a failed request can still have stored the object
        uploadedKeys.push(key);
        await storage.upload(buffer, key, mimeType);

        uploadedFiles.push({
          id: fileId,
          filename,
          originalName: file.name,
          url: buildSubmissionFileUrl(submissionId, filename),
          mimeType,
          size: buffer.length,
          uploadedAt: new Date(),
        });
      }
    } catch (uploadError) {
      await cleanupUploadedFiles(uploadedKeys, storage, {
        submissionId,
        reason: "upload_error",
      });
      if (uploadError instanceof StorageConfigurationError) {
        captureException(uploadError, {
          operation: "File upload storage configuration error",
          submissionId,
        });
        return NextResponse.json(
          { error: uploadError.message },
          { status: 503 }
        );
      }
      throw uploadError;
    }

    let updatedSubmission;
    try {
      updatedSubmission = await Submission.findOneAndUpdate(
        {
          _id: submission._id,
          assignment: assignmentId,
          student: studentId,
          deletedAt: null,
          status: "draft",
          $expr: {
            $lte: [
              {
                $add: [
                  { $size: { $ifNull: ["$files", []] } },
                  uploadedFiles.length,
                ],
              },
              maxFiles,
            ],
          },
        },
        {
          $push: {
            files: { $each: uploadedFiles },
          },
        },
        { returnDocument: "after" }
      );
    } catch (dbError) {
      // The write may have been committed even though the reply was lost
      let recorded;
      try {
        recorded = await Submission.findOne({
          _id: submission._id,
          "files.id": { $in: uploadedFiles.map((f) => f.id) },
        }).setOptions({ includeSoftDeleted: true });
      } catch (lookupError) {
        captureException(lookupError, {
          operation: "Attach outcome unknown, keeping stored files",
          submissionId,
          keys: uploadedKeys,
        });
        throw dbError;
      }

      if (!recorded) {
        await cleanupUploadedFiles(uploadedKeys, storage, {
          submissionId,
          reason: "db_update_error",
        });
        throw dbError;
      }

      captureException(dbError, {
        operation: "Attach reported an error after committing",
        submissionId,
      });
      updatedSubmission = recorded;
    }

    if (!updatedSubmission) {
      await cleanupUploadedFiles(uploadedKeys, storage, {
        submissionId,
        reason: "conditional_update_not_applied",
      });

      const latest = await Submission.findOne({
        _id: submission._id,
        assignment: assignmentId,
        student: studentId,
      }).lean();

      if (!latest) {
        return NextResponse.json(
          { error: "Submission not found" },
          { status: 404 }
        );
      }

      if (latest.status !== "draft") {
        return NextResponse.json(
          { error: getImmutableSubmissionError(latest.status) },
          { status: 400 }
        );
      }

      return NextResponse.json(
        { error: `Maximum ${maxFiles} files allowed` },
        { status: 400 }
      );
    }

    return NextResponse.json({
      files: uploadedFiles,
      totalFiles: updatedSubmission.files?.length ?? uploadedFiles.length,
    });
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

    if (!assignment || (!isPublishedForLearners(assignment) && !perms.canEdit)) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    let storage: FileStorage;
    try {
      storage = getUploadStorage();
    } catch (error) {
      if (error instanceof StorageConfigurationError) {
        captureException(error, {
          operation: "File upload storage configuration error",
          courseId: id,
          assignmentId,
        });
        return NextResponse.json({ error: error.message }, { status: 503 });
      }
      throw error;
    }

    let submission = await Submission.findOne({
      assignment: assignmentId,
      student: user.userId,
    });

    if (submission && submission.status !== "draft") {
      return NextResponse.json(
        { error: getImmutableSubmissionError(submission.status) },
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
      maxFileSize: maxUploadBytes(assignment.projectSettings),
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
      if (buffer.length > settings.maxFileSize) {
        return NextResponse.json(
          { error: `File too large. Maximum size is ${formatSizeLimit(settings.maxFileSize)}` },
          { status: 400 }
        );
      }
      const magicError = validateFileMagic(buffer, file.name);
      if (magicError) {
        return NextResponse.json({ error: magicError }, { status: 400 });
      }
      preparedFiles.push({ file, buffer });
    }

    const isNewDraft = !submission;
    if (!submission) {
      submission = await ensureDraftSubmission(assignmentId, user.userId);
    }

    if (!submission) {
      return NextResponse.json(
        { error: "Submission not found" },
        { status: 404 }
      );
    }

    const assignmentGone = () =>
      NextResponse.json({ error: "Project not found" }, { status: 404 });
    const submissionId = submission._id.toString();

    let response: NextResponse;
    try {
      response = await storeAndAttach({
        submission,
        assignmentId,
        studentId: user.userId,
        preparedFiles,
        maxFiles,
        storage,
      });
    } catch (error) {
      if (isNewDraft && (await discardIfAssignmentDeleted(assignmentId, submissionId))) {
        return assignmentGone();
      }
      throw error;
    }

    // The assignment can be deleted while this request is running
    if (
      (response.ok || isNewDraft) &&
      (await discardIfAssignmentDeleted(assignmentId, submissionId))
    ) {
      return assignmentGone();
    }

    return response;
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

    if (!assignment || (!isPublishedForLearners(assignment) && !perms.canEdit)) {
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

    if (submission.status !== "draft") {
      return NextResponse.json(
        { error: getImmutableSubmissionError(submission.status) },
        { status: 400 }
      );
    }

    const file = submission.files?.find((f) => f.id === fileId);
    if (!file) {
      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }

    if (!isSafeFilename(file.filename)) {
      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }

    const storageKey = buildSubmissionFileKey(
      submission._id.toString(),
      file.filename
    );

    const updatedSubmission = await Submission.findOneAndUpdate(
      {
        _id: submission._id,
        assignment: assignmentId,
        student: user.userId,
        deletedAt: null,
        status: "draft",
        "files.id": fileId,
      },
      {
        $pull: { files: { id: fileId } },
      },
      { returnDocument: "after" }
    );

    if (!updatedSubmission) {
      const latest = await Submission.findOne({
        _id: submission._id,
        assignment: assignmentId,
        student: user.userId,
      }).lean();

      if (!latest) {
        return NextResponse.json(
          { error: "Submission not found" },
          { status: 404 }
        );
      }

      if (latest.status !== "draft") {
        return NextResponse.json(
          { error: getImmutableSubmissionError(latest.status) },
          { status: 400 }
        );
      }

      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }

    try {
      await getStorage().delete(storageKey);
    } catch (storageError) {
      captureException(storageError, {
        operation: "File delete storage error",
        submissionId: submission._id.toString(),
        fileId,
        key: storageKey,
      });
    }

    return NextResponse.json({
      message: "File deleted successfully",
      totalFiles: updatedSubmission.files?.length ?? 0,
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

    if (!assignment || (!isPublishedForLearners(assignment) && !perms.canEdit)) {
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
