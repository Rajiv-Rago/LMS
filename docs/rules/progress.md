# Lesson progress

## Marking lessons

A signed-in user marks a lesson done, and can undo it. Nothing is marked by scrolling or time spent. It works for any published lesson in a published module of a course they can view, including their own courses without enrolling. Drafts can't be marked, by editors either. Marking a done lesson again keeps the first time. Opening a lesson is recorded only when the page reports a visit.

- Enforced in: `app/api/courses/[id]/modules/[moduleId]/lessons/[lessonId]/progress/route.ts`, `lib/models/LessonProgress.ts`, `app/(dashboard)/courses/[id]/modules/[moduleId]/lessons/[lessonId]/page.tsx`.
- Tested in: `__tests__/integration/progress/progress.test.ts` ("lets the owner mark and undo in their own course without enrolling", "keeps the first time a lesson was marked done", "works for enrolled and shared users and for any reader of a published course", "refuses drafts and lessons or modules from another course", "allows only one record per user and lesson", "survives concurrent marks with a single record").

## Privacy

Progress belongs to the learner. No response gives anyone else's, to editors and admins included.

- Enforced in: the progress routes, `app/api/courses/learning/route.ts`, each filtering by the signed-in user.
- Tested in: `__tests__/integration/progress/progress.test.ts` ("never shows one person's progress to another, editors and admins included").

## Counting and completion

Only published lessons in published modules count. A course is complete when all of them are done and there is at least one; module tests don't count. The percentage is rounded down, so 100 means complete.

- Enforced in: `lib/courseProgress.ts`.
- Tested in: `lib/courseProgress.test.ts` ("is complete only when every published lesson is done", "never rounds an unfinished course up to 100 percent", "is not complete when there is no published lesson", "ignores unpublished lessons and modules in both numbers, and keeps their marks").

## Continue

"Continue" is the first lesson not done, in module and lesson order, starting from the last visited lesson that still counts (that lesson itself if it isn't done). If there is none after it, the search starts again from the beginning. With no visit it starts at the first lesson. A complete course has none.

- Enforced in: `lib/courseProgress.ts`, `app/(dashboard)/courses/[id]/overview/page.tsx`, `app/(public)/courses/[id]/CoursePreview.tsx`, `app/(dashboard)/courses/[id]/modules/[moduleId]/lessons/[lessonId]/page.tsx`.
- Tested in: `lib/courseProgress.test.ts` ("starts at the first lesson not done when nothing was visited", "continues from the last visited lesson, including that lesson if not done", "looks again from the beginning when nothing is left after the last visit"), `__tests__/integration/progress/progress.test.ts` ("continues from an earlier visit when the last visited lesson was since %s").

## Trashed and removed courses

A trashed course has no progress routes and leaves the course list; restoring it brings the progress back. A course removed by moderation keeps progress for its editors and for enrolled and shared users only, as for viewing.

- Enforced in: the progress routes through `getCoursePermissions`, `app/api/courses/learning/route.ts`, the soft-delete hook in `lib/models/Course.ts`.
- Tested in: `__tests__/integration/progress/progress.test.ts` ("hides a trashed course from all three progress routes until it is restored", "keeps a moderation-removed course for members only").

## Changes, export and deletion

Editing or regenerating a lesson keeps its mark, and an unpublished lesson's mark returns when it is published again. Deleting a lesson or module, including from the syllabus, removes its progress. Leaving a course keeps it. It is in the account export and is deleted with the account. Purging a trashed course deletes it.

- Enforced in: the lesson and module delete routes, `app/api/courses/ai/[courseId]/syllabus/route.ts`, `lib/courseTrash.ts`, `app/api/users/me/export/route.ts`, `app/api/users/me/delete/route.ts`.
- Tested in: `__tests__/integration/progress/progress.test.ts` ("keeps the mark when a lesson is edited, and brings it back after republishing", "removes progress when deleting a %s", "keeps progress when a learner leaves a course", "exports only the user's own progress and removes it with the account", "removes a course's progress only when the trashed course is purged"). No test regenerates a lesson.

## Course list

`GET /api/courses/learning` lists the courses a user created or enrolled in, leaving out trashed ones and ones only shared with them. The most recently visited come first, then the newest. Someone who joined gets module and lesson counts for published content only.

- Enforced in: `app/api/courses/learning/route.ts`, `app/(dashboard)/dashboard/page.tsx`, `components/dashboard/CourseSection.tsx`, `components/dashboard/CourseCard.tsx`.
- Tested in: `__tests__/integration/progress/progress.test.ts` ("lists created and joined courses once, without trashed or shared-only ones", "sorts by last visit then newest, and pages without repeats").
