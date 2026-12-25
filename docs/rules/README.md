# Business rules

These files describe how Kantigo behaves today. Each rule names the code that enforces it and the tests that cover it, or says that there is no test.

- [access.md](access.md): accounts, roles, sharing, publication and hidden fields
- [quizzes-and-grading.md](quizzes-and-grading.md): attempts, saves, expiry, grades and answer keys
- [submissions-and-files.md](submissions-and-files.md): uploads, downloads, deletion and course trash
- [ai-generation.md](ai-generation.md): credits, reservations and course generation
- [progress.md](progress.md): marking lessons done, resume, completion and the course list

Edit these files in the same commit as the code, and record the change in `docs/updates/`. Pending designs live in `docs/plans/` and don't describe current behaviour.

Terms used below:

- **Admin:** `role: "admin"`. The only other account role is `user`.
- **Instructor / owner:** the course's `instructor` / `owner` fields.
- **Editor:** the instructor, the owner or an admin.
- **Enrolled:** has an `Enrollment` record for the course.
- **Shared:** listed in the course's `sharedWith`.
