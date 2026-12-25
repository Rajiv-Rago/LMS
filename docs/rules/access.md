# Access

## Accounts and roles

Accounts are `user` or `admin`. Teaching and learning are decided per course, not by account role. Registration always creates a `user`; admins are created with `npm run create-admin -- <email>`.

- Enforced in: `app/api/auth/register/route.ts`, `lib/models/User.ts`, `scripts/create-admin.ts`.
- Tested in: `__tests__/integration/auth/register.test.ts` ("ignores role field in registration body"). No automated test for the admin script.

## Sessions

Sign-in uses Auth.js (email and password, Google, GitHub). API routes accept a session only while its row in the session registry is valid and the account still exists. Five failed passwords lock an account for 15 minutes. Resetting a password signs the account out everywhere: every session created before it is refused, including one from a sign-in that overlapped the reset. A reset link works once. A provider link can be completed only if no password reset has happened since it was started. Changing requests need the `X-Requested-With: XMLHttpRequest` header. The app refuses to start when `AUTH_SECRET` is missing, shorter than 32 characters or a known placeholder.

- Enforced in: `auth.ts`, `lib/auth/middleware.ts`, `lib/auth/credentials.ts`, `lib/auth/sessionRegistry.ts`, `app/api/auth/reset-password/route.ts`, `app/api/auth/providers/link-intent/route.ts`, `lib/auth/oauth.ts`, `lib/env.ts`, `instrumentation.ts`.
- Tested in: `lib/auth/middleware.test.ts` ("returns null when the Auth.js session registry row was revoked"), `__tests__/integration/auth/resetPassword.test.ts` ("signs the account out everywhere and leaves other accounts signed in", "refuses a sign-in that was checking the old password while the reset ran", "accepts a reset link once when it is used twice at the same moment", "refuses a provider link started before the reset"), `lib/auth/credentials.test.ts` ("locks the account and logs account.locked on the fifth bad password"), `lib/env.test.ts` ("rejects missing, blank, whitespace-only, and short AUTH_SECRET values"), `__tests__/integration/files/assignmentFiles.test.ts` ("rejects POST uploads missing the X-Requested-With CSRF header with 403").

## Verified email

Publishing a course, the tutor, the course intake, dashboard and YouTube generation, module and lesson generation, and resource refresh require a verified email. Signing in does not.

- Enforced in: `requireVerifiedEmail` in `lib/auth/middleware.ts`, called by the course update route, the course intake and AI routes.
- Tested in: `app/api/courses/diagnostic/route.test.ts` ("requires a verified email"). No dedicated test found for the other routes.

## Editors

Instructors, owners and admins can change a course. Whoever creates a course is both its instructor and its owner. Editors see drafts and answer keys, and grade submissions, including in courses they created.

- Enforced in: `getCoursePermissions` in `lib/auth/coursePermissions.ts`. The syllabus, module and course-wide generation routes under `app/api/courses/ai/` are stricter and require the owner.
- Tested in: `lib/auth/coursePermissions.test.ts` ("canEdit is true when isInstructor OR isOwner OR isAdmin").

## Who can view a course

`accessLevel` is `restricted` (default), `unlisted` or `published`. Unlisted and published courses can be read by anyone, including signed-out visitors, unless moderation removed them. Only published courses appear in the catalog. Editors, enrolled and shared users can view a course at any access level.

- Enforced in: `getCoursePermissions`, `app/api/courses/route.ts`.
- Tested in: `__tests__/integration/courses/accessLevel.test.ts` ("returns 404 for restricted course to unauthenticated user"), `__tests__/integration/courses/catalog.test.ts` ("excludes restricted and unlisted courses from catalog").

## Public course preview

The preview page `/courses/<id>` and its share image open without signing in; every other page under `/courses` sends signed-out visitors to sign-in. A course the visitor can't view (restricted, moderation-removed, trashed or missing) shows as not found, and its title and description stay out of the page metadata and preview image.

- Enforced in: `proxy.ts`, `app/(public)/courses/[id]/page.tsx` and `opengraph-image.tsx`, `getCoursePermissions`.
- Tested in: `proxy.test.ts` ("opens the course preview %s without a session", "still redirects %s to login"), `__tests__/integration/courses/publicPreview.test.ts` ("reveals nothing about a %s course", "names a %s course").

## Enrolment

Signed-in users can enrol in unlisted or published courses that moderation hasn't removed. Restricted courses refuse new enrolments, and instructors can't enrol in their own course.

- Enforced in: `app/api/courses/[id]/enroll/route.ts`.
- Tested in: `__tests__/integration/courses/accessLevel.test.ts` ("blocks enrollment in restricted courses"), `__tests__/integration/courses/enrollment.test.ts` ("prevents an instructor from enrolling in their own course"), `__tests__/integration/courses/accessControlHardening.test.ts` ("refuses enrollment in moderation-removed courses for both outsiders and shared-with users").

## Sharing is view-only

Editors can share a course by email (up to 5 people; no limit for admins). Shared users read published content, use the tutor on it, and can see assignments, quiz status and grades. They can't edit, generate, regenerate or revert. Sharing alone doesn't let them start or submit work.

- Enforced in: `app/api/courses/[id]/share/route.ts`, `getCoursePermissions`.
- Tested in: `__tests__/integration/courses/sharingAndAssignmentRules.test.ts` ("enforces canEdit on generate, resources, and revert across all 7 audiences with zero side effects for rejected shared users", "allows shared-with users to use tutor on published content while blocking drafts across chat and context endpoints"). No test for the 5-person limit.

## Assignments, quizzes and grades

Reading them requires being an editor, enrolled or shared; a public course alone is not enough. Starting, saving and submitting require enrolment, for editors too.

- Enforced in: `canReadCourseAssignments` and the routes under `app/api/courses/[id]/assignments/`.
- Tested in: `lib/auth/coursePermissions.test.ts` ("canReadCourseAssignments allows editors, enrolled students, and shared users, and rejects signed-out and unrelated users even on published/unlisted courses"), `__tests__/integration/quiz/start.test.ts` ("rejects non-enrolled course owner from taking the quiz as a student").

## Publication at each level

- **Course:** `accessLevel` controls the public. Enrolled and shared users keep access to a restricted course.
- **Module and lesson:** non-editors see a lesson only when both it and its module are published.
- **Assignment:** non-editors see published assignments only. A module's draft state hides its title on the assignment, not the assignment.
- **AI content:** non-editors see approved items whose lesson and module are published.
- **Tutor:** context follows the same rules.

Enforced in: the module, lesson and assignment routes under `app/api/courses/[id]/`, `app/api/ai/generate/route.ts`, `lib/ai/services/tutorContext.ts`.

Tested in: `__tests__/integration/courses/accessControlHardening.test.ts` ("filters unpublished modules and lessons for signed-out, unrelated, enrolled, and shared-with users while keeping them for editors"), `__tests__/integration/assignments/crud.test.ts` ("hides unpublished module title from non-editors but shows it to editors"), `__tests__/integration/ai/generateAccessControl.test.ts` ("prevents non-editors and shared-with users from bypassing approvalStatus via ?status or seeing unpublished lesson/module content"), `lib/ai/services/tutorContext.test.ts` ("rejects published lesson in an unpublished module for non-editors but allows editors").

## Child records belong to the course in the URL

A module, lesson, assignment or submission from another course is treated as not found.

- Enforced in: each nested route.
- Tested in: `__tests__/integration/courses/accessControlHardening.test.ts` ("returns 404 and leaves target records untouched for cross-course lesson and module operations"), `__tests__/integration/courses/aiCourseRoutesAccess.test.ts` ("rejects foreign moduleId and lessonId with 404 before mutating or deleting any course modules/lessons").

## Hidden fields

Non-editors don't receive instructor email, the shared list, the syllabus prompt or learner profile, or a lesson's editor-only fields (AI context, previous versions, generation config, outline). Course responses carry counts, not a student roster.

- Enforced in: `app/api/courses/[id]/route.ts`, `app/api/courses/route.ts`, `app/api/courses/[id]/modules/lessonVisibility.ts`.
- Tested in: `__tests__/integration/courses/accessControlHardening.test.ts` ("omits aiContext and internal/previous-version fields for non-editors and preserves generationStatus for shared-with", "redacts sensitive fields for non-editors while preserving counts and caller enrollment status").

## Tutor chat history

Sessions belong to their user. Sessions for courses the user can no longer view, or that are in the trash, are hidden; their owner can still delete them.

- Enforced in: the routes under `app/api/ai/chat/`.
- Tested in: `__tests__/integration/ai/tutorSessions.test.ts` ("hides sessions for lost-access and soft-deleted courses in list, detail, and resume, while still allowing owner deletion").

## Account deletion

Deleting an account removes its enrolments, chats, notifications, sessions, submitted text and uploaded files, and anonymises the profile. Grades and quiz attempts stay with the course under "Deleted User". Stored files are removed after the account is deleted; a storage failure is logged and not retried.

- Enforced in: `app/api/users/me/delete/route.ts`.
- Tested in: `__tests__/integration/account/deletion.test.ts` ("removes uploaded files with the account when storage %s").

## Account export

The export includes the user's own submissions and grades even after they leave a course. Quiz results are reduced the same way as on screen.

- Enforced in: `app/api/users/me/export/route.ts`.
- Tested in: `__tests__/integration/account/export.test.ts` ("strips per-question quiz results when showCorrectAnswers is false while keeping export complete"). No test removes the enrolment before exporting.

## Known limits

- Moderation removal hides a course from the public; editors, enrolled and shared users keep access.
- A course's creator is its instructor, so cannot enrol in it or take its quizzes.
