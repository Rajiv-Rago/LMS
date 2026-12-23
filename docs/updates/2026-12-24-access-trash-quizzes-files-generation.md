# Access, course trash, quizzes, files and generation

Current behaviour is described in [docs/rules](../rules/README.md).

## What changed

- **Access:** one set of permission and publication checks across courses, modules, lessons, assignments, AI content and files. Sharing is view-only. Assignments, quizzes and grades need enrolment or sharing; submitting needs enrolment.
- **Course trash:** deletion is recoverable, with a Trash list and restore. Purging is shared by admins and an opt-in timer, with a 15-minute minimum age.
- **Quizzes:** answers save as picked, with revision conflicts handled; expired attempts are graded from saved answers; scores follow the assignment's points.
- **Files:** uploads, downloads and deletion go through local or S3 storage; project files lock on submission; the grading page lists them.
- **Accounts:** deleting an account also removes its uploaded files; storage failures are logged.
- **Credits:** course requests are charged only when valid, and refunded if they can't be queued.
- **Libraries:** Mongoose 9, Next.js 16.5 and Zod 4.6. Mongoose 9 needs Node.js 20.19 or later.
- **Generation:** lesson leases and module reservations prevent double work and double charges; finished content survives failed regeneration; a course generated from a syllabus appears only when complete; jobs have owners and heartbeats.

## Deployment

- `AUTH_SECRET` must be at least 32 characters and not a placeholder, or the app won't start. The Docker build generates its own throwaway value.
- Storage: `STORAGE_PROVIDER=local` uses `data/uploads/`, which must persist. Serverless production needs `s3` with `S3_BUCKET`, `S3_REGION` and credentials, plus optional `S3_ENDPOINT` and `S3_FORCE_PATH_STYLE`. Grant get, put, delete and list on a private bucket.
- Trash: `COURSE_TRASH_DAYS` (default 30) and `COURSE_TRASH_AUTO_PURGE` (default `false`). Turning purging on, or shortening the period, also applies to courses already in trash. Back up first.
- Indexes: `Course` gains a unique partial index on `syllabusJobId`. Mongoose builds it automatically; if automatic indexing is disabled, create it before deploying.
- New fields on jobs, modules and submissions need no migration.
