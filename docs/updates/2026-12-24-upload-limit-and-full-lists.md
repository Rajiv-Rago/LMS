# Upload limit setting and complete lists

- **`MAX_UPLOAD_SIZE_MB`** sets the largest file a student may upload. The default is 4, down from 10, because Vercel refuses requests over 4.5 MB. Self-hosted installs can raise it to 100. A reverse proxy may have its own limit.
- Projects follow this setting unless they have a lower limit of their own. Projects saved with the former 10 MB default follow it too.
- The page uploads several files one at a time, so together they can't exceed the request limit.
- The Courses, Assignments, Submissions and Gradebook pages and the dashboard show every item instead of the first page.
