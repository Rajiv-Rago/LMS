import { NextRequest, NextResponse } from "next/server";
import path from "path";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/db";
import { Assignment, Course, Submission } from "@/lib/models";
import { authenticate } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { captureException } from "@/lib/logger";
import { getStorage, InvalidStorageKeyError } from "@/lib/storage";
import {
  buildSubmissionFileKey,
  isSafeFilename,
  isValidSubmissionId,
  SUBMISSIONS_STORAGE_PREFIX,
} from "@/lib/submissionFiles";

// Only these path prefixes are served — default-deny everything else
const ALLOWED_PREFIXES = [SUBMISSIONS_STORAGE_PREFIX];

function buildContentDisposition(filename: string): string {
  const cleaned = path
    .basename(filename.replace(/\\/g, "/"))
    .replace(/[\r\n\0]/g, "")
    .trim();
  const safeName =
    cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "download";
  const ascii = safeName.replace(/[^\x20-\x7E]|["\\]/g, "_");
  const encoded = encodeURIComponent(safeName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function notFoundResponse(): NextResponse {
  return NextResponse.json({ error: "File not found" }, { status: 404 });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const user = await authenticate(request);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const segments = await params;
    const pathSegments = segments.path;

    // Must match /api/files/submissions/<submissionId>/<filename>
    if (!Array.isArray(pathSegments) || pathSegments.length !== 3) {
      return notFoundResponse();
    }

    const [prefix, submissionId, filename] = pathSegments;
    if (!ALLOWED_PREFIXES.includes(prefix)) {
      return notFoundResponse();
    }

    if (
      !isValidSubmissionId(submissionId) ||
      !mongoose.Types.ObjectId.isValid(submissionId)
    ) {
      return notFoundResponse();
    }

    if (!isSafeFilename(filename)) {
      return notFoundResponse();
    }

    let storageKey: string;
    try {
      storageKey = buildSubmissionFileKey(submissionId, filename);
    } catch {
      return notFoundResponse();
    }

    await dbConnect();

    const submission = await Submission.findById(submissionId);
    if (!submission || submission.deletedAt) {
      return notFoundResponse();
    }

    const assignment = await Assignment.findById(submission.assignment);
    if (!assignment || assignment.deletedAt) {
      return notFoundResponse();
    }

    const course = await Course.findById(assignment.course);
    if (!course || course.deletedAt) {
      return notFoundResponse();
    }

    const perms = await getCoursePermissions(course, user);
    const isSubmissionOwner = submission.student.toString() === user.userId;

    if (!isSubmissionOwner && !perms.canEdit) {
      return notFoundResponse();
    }

    const recordedFile = submission.files?.find(
      (f) => f.filename === filename
    );
    if (!recordedFile) {
      return notFoundResponse();
    }

    let fileBuffer: Buffer | null;
    try {
      fileBuffer = await getStorage().download(storageKey);
    } catch (error) {
      if (error instanceof InvalidStorageKeyError) {
        return notFoundResponse();
      }
      throw error;
    }

    if (!fileBuffer) {
      return notFoundResponse();
    }

    const downloadName = recordedFile.originalName || filename;

    return new NextResponse(new Uint8Array(fileBuffer), {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": buildContentDisposition(downloadName),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    captureException(error, { operation: "File serve error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
