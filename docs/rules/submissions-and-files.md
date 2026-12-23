# Submissions, files and course trash

## Submitting

Enrolled users submit text or a URL to published assignments. Quizzes go through the quiz routes. A graded or returned submission can't be changed. A submitted text or URL answer can be edited until graded; a submitted project can't be reopened.

- Enforced in: `app/api/courses/[id]/assignments/[assignmentId]/submissions/route.ts`.
- Tested in: `__tests__/integration/assignments/submissions.test.ts` ("rejects quiz assignments on POST submissions", "prevents modifying a graded submission"), `__tests__/integration/files/assignmentFiles.test.ts` ("does not let a student reopen a submitted project to unlock its files").

## Project file storage

Files go through `lib/storage`: local disk (`data/uploads/`) by default, or S3 with `STORAGE_PROVIDER=s3`. Serverless production rejects uploads to local disk. Count and extension limits come from the assignment. The largest file is `MAX_UPLOAD_SIZE_MB` (4 by default), or the project's own limit when that is lower. The page sends files one at a time. Images, PDFs, ZIP files and Office documents must have content that matches their extension; other formats are not checked beyond rejecting ones that are clearly something else. Users add and remove only their own files, and only while the submission is a draft.

- Enforced in: `app/api/courses/[id]/assignments/[assignmentId]/files/route.ts`, `lib/storage/factory.ts`, `lib/utils/fileMagic.ts`, `lib/uploadLimits.ts`.
- Tested in: `__tests__/integration/files/assignmentFiles.test.ts` ("applies the site upload limit to projects that have no lower limit", "allows first draft submission, transitions to submitted, and locks file add/delete once submitted", "enforces maxFiles under simultaneous uploads from a cold start and removes rejected stored files", "rejects uploads in serverless production when STORAGE_PROVIDER is local").

## Downloads

`/api/files/submissions/<submissionId>/<filename>` serves a recorded file to its submitter or a course editor, always as an attachment. Files under a deleted course, assignment or submission are not served.

- Enforced in: `app/api/files/[...path]/route.ts`.
- Tested in: `__tests__/integration/files/serve.test.ts` ("returns 404 for an enrolled classmate, another student, and an editor of a different course", "returns 404 when the submission, assignment, or course is soft-deleted").

## Deletion order

Records are removed before files, so no record points at a missing file. Deleting a file removes its entry first. Deleting an assignment commits the database deletion, then removes files; a file failure is logged and the deletion stands. A course purge is the exception: it removes files first and keeps the records if that fails, so it can be retried.

- Enforced in: the files route, `app/api/courses/[id]/assignments/[assignmentId]/route.ts`, `lib/submissionFiles.ts`, `lib/courseTrash.ts`.
- Tested in: `__tests__/integration/files/assignmentFiles.test.ts` ("removes DB record first on delete and logs storage failures without leaving a dangling record"), `__tests__/integration/files/submissionConsistency.test.ts` ("succeeds and logs the ids when only some files can be removed", "keeps records and files when the transaction fails"), `lib/courseTrash.test.ts` ("keeps submission records when stored files cannot be deleted, then finishes on retry").

## Course trash

Deleting a course moves it to trash and hides it. Editors can list and restore their trashed courses; admins see all of them.

Automatic purging is off unless `COURSE_TRASH_AUTO_PURGE=true`. While it is off, trashed courses never expire. When on, courses older than `COURSE_TRASH_DAYS` (default 30) leave the user's trash and are purged by a Node.js timer at startup and hourly. This applies to courses deleted earlier too. Admins can restore regardless of age until a purge begins.

A purge, automatic or by an admin, needs the course to have been in trash for at least 15 minutes. It removes files, submissions, course content, enrolments, chats, AI content, reports and notifications. Audit, AI generation, usage and job records stay.

- Enforced in: `lib/courseTrash.ts`, `app/api/courses/trash/route.ts`, `app/api/admin/trash/route.ts`, `instrumentation.ts`.
- Tested in: `lib/courseTrash.test.ts` ("enforces the exact 15-minute minimum purge age while allowing immediate sentinel retry", "is safe against a restore racing with a purge"), `app/api/courses/trash/route.test.ts` ("enforces CSRF, auth, validation, permissions, retention and purging sentinel"), `instrumentation.test.ts` ("keeps automatic trash purging off by default on Node.js while still validating env").

## Course limit

Free accounts may own 5 courses that aren't in trash (no limit for plus and admin). Generating from the dashboard and restoring from trash check this limit.

- Enforced in: `checkOwnedCourseLimit` in `lib/courseTrash.ts`, `app/api/courses/generate/route.ts`, `app/api/courses/trash/route.ts`.
- Tested in: `__tests__/integration/courses/generation.test.ts` ("returns 429 when user has 5 generated courses"), `app/api/courses/trash/route.test.ts` ("excludes deleted AI courses from generation/my-courses counts and prevents delete-generate-restore from exceeding the limit").

## Known limits

- The purge timer runs inside the app process, so it isn't reliable on serverless hosting.
- A failed file cleanup after assignment deletion leaves stray files; the log names them.
- Vercel refuses requests over 4.5 MB, so raising `MAX_UPLOAD_SIZE_MB` above about 4.4 has no effect there.
