# AGENTS.md

Guidance for coding agents working in this repository.

## Project

Kantigo (kantigo.dev) is a learning platform that turns a topic into a structured path. People create courses with modules, lessons and assignments, or generate them with AI; others enrol or are given view access, submit work and take quizzes.

## Commands

```bash
npm run dev              # Dev server at http://localhost:3000
npm run build            # Production build
npm start                # Production server
npm test                 # Jest
npm test -- path/to/file.test.ts
npm run test:watch
npm run test:coverage
npm run lint             # ESLint
npm run seed             # Demo data (development database only)
npm run migrate          # Database migrations
npm run create-admin -- <email>
```

## Environment

[`.env.example`](.env.example) lists every variable and [`lib/env.ts`](lib/env.ts) validates them at startup.

- Required: `MONGODB_URI`, and `AUTH_SECRET` (at least 32 characters, no placeholder values).
- OAuth: `AUTH_GOOGLE_ID`/`AUTH_GOOGLE_SECRET`, `AUTH_GITHUB_ID`/`AUTH_GITHUB_SECRET`.
- AI (at least one key): `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `CEREBRAS_API_KEY`, `OPENROUTER_API_KEY`; `AI_PROVIDER`, `AI_MODEL`; `AI_RATE_LIMIT_ENABLED`.
- Other: `YOUTUBE_API_KEY`, `BRAVE_SEARCH_API_KEY`, `STORAGE_PROVIDER` and `S3_*`, `QUEUE_ENABLED`, `EMAIL_PROVIDER`, `COURSE_TRASH_DAYS`, `COURSE_TRASH_AUTO_PURGE`.

## Architecture

### Routes and auth

- `app/(auth)/`: login, register, password reset.
- `app/(dashboard)/`: signed-in pages with the sidebar.
- `app/(public)/`: explore, course preview, legal pages.
- `app/api/`: route handlers.

Sign-in uses Auth.js (`auth.ts`) with credentials, Google and GitHub, JWT session cookies and a server-side session registry. `proxy.ts` redirects signed-out visitors away from dashboard paths, adds security headers and rate-limits some auth endpoints; the dashboard layout also checks `GET /api/auth/me`.

### API route pattern

1. `requireCsrf(request)` on changing requests.
2. `authenticate(request)` for the user (`userId`, `role`, `subscriptionTier`, `emailVerified`).
3. `await dbConnect()` before database work.
4. `getCoursePermissions(course, user)` from `lib/auth/coursePermissions.ts` for anything under a course.
5. Validate input with Zod and return `NextResponse.json()`.

`requireAuth` and `requireRole` in `lib/auth/middleware.ts` wrap steps 1 and 2. In Next.js 16 route params are async: `const { id } = await params;`.

### Data model

```
User (user | admin; tier free | plus | admin)
└── Course (instructor, owner, sharedWith, accessLevel)
    ├── Module
    │   └── Lesson (text | video | file)
    ├── Assignment (standard | quiz | project)
    │   └── Submission (one per user)
    ├── Enrollment
    └── AIChatSession
```

Enrolment lives in the `Enrollment` collection; `Course.enrolledStudents` is deprecated. There is no course type: content type is a property of the lesson.

### AI (`lib/ai/`)

- Providers in `lib/ai/providers/`: OpenAI, Anthropic, Gemini, Cerebras, OpenRouter, behind a common interface, using LangChain chat models. Create one with `createAIProvider(config)`.
- Services in `lib/ai/services/`: syllabus, lesson content, tutor and tutor context, learning resources, web research. `lib/ai/intake/` runs the learner assessment.
- `lib/ai/utils/providerResolver.ts` picks a provider: request provider, request tier, course preferences, user preferences, `AI_PROVIDER`/`AI_MODEL`, then OpenAI.
- Models: `lib/ai/utils/modelRegistry.ts`; tiers: `lib/ai/utils/tierCatalog.ts`.
- Request schemas: `lib/validation/aiSchemas.ts`.

Background jobs are in `lib/queue/` (MongoDB queue, or inline when `QUEUE_ENABLED` is off).

### YouTube (`lib/youtube/`)

`packages/youtube-learning-path/` is a plain folder in this repository. Only its `src/core/` is imported, as `@youtube-core/*`. `YouTubePathService` searches and structures a path, `lib/queue/handlers/youtubeGeneration.ts` saves it, and `POST /api/courses/youtube/generate` enqueues it. Course generation also uses the core search to fill video lessons.

`packages/web-search/` is a separate LM Studio plugin that the app does not use.

### Components

`components/` is organised by feature: `ai`, `course`, `dashboard`, `lesson`, `nav`, `project`, `quiz`, `tutor`, `ui`.

## Conventions

- Connect with `dbConnect()` from `lib/db.ts`.
- Define models with `mongoose.models.X || mongoose.model()`.
- Mongoose 9: `pre` hooks don't take `next`, updates written as a pipeline need `{ updatePipeline: true }`, and `returnDocument: "after"` replaces `new: true`.
- Aliases: `@/*` is the repository root, `@youtube-core/*` the YouTube core.
- Files go through `lib/storage`, never direct disk paths.
- Colours: primary `indigo-600`/`indigo-500`; AI gradient `from-indigo-600 to-violet-600`; YouTube gradient `from-red-600 to-indigo-600`; success `emerald-500`; highlights `amber-500`; neutrals Zinc; email `#4f46e5`.

Stack: Next.js 16 (App Router), React 19, Tailwind CSS 4, MongoDB with Mongoose 9, Auth.js, Zod 4, Jest 30, TypeScript (strict).

## Business rules

Current rules live in [`docs/rules/`](docs/rules/README.md). Read the file for the area you're changing first. If your change alters a rule, update that file in the same commit and add a note in `docs/updates/`. Plans in `docs/plans/` don't describe current behaviour.

The repository is public. Documents describe rules, not weaknesses or ways to attack them, and contain no personal details or account names.

## Worktrees

A new worktree has no `node_modules`. For tests, lint and typecheck you can link the main checkout's copy, when `package.json` and the lock file match:

```bash
[ -e node_modules ] || ln -s "<main checkout>/node_modules" node_modules
```

`npm run build` needs a real install. Swap the link first:

```bash
unlink node_modules && npm ci
```

Remove the link only with `unlink`. `rm -rf node_modules/` through the link deletes the main checkout's dependencies.

## Verification

Run these before every commit, each as its own command, and report any you skipped:

```bash
npx tsc --noEmit
npm run lint
npm test
npm run build   # for features, routes, config or dependencies
```

`npm run dev` compiles pages only when visited, so only a build catches every route. Don't pipe test or typecheck output into `head` or `tail`, which hides the exit code; use `set -o pipefail` or write to a file. The build needs `MONGODB_URI` and `AUTH_SECRET` set.

## Live MongoDB checks

Tests use `mongodb-memory-server` and need no running database. For a check against a live server, start a disposable one:

```bash
docker run -d --rm --name kantigo-test-mongo -p 127.0.0.1::27017 mongo:7
docker port kantigo-test-mongo 27017
```

Use a database of its own, run the check as a small script rather than inside Jest, keep its output with the report, and drop the database afterwards.

## Delegating work

Every subagent brief includes:

- The absolute checkout path, branch and commit range. For commits that aren't checked out, tell the agent to read files with `git show <sha>:path`.
- The files the agent owns. In a shared checkout, commit only those paths (`git commit -- <paths>`), and stop and report if other files changed unexpectedly.
- The verification commands to run, and a request to report which were skipped.
