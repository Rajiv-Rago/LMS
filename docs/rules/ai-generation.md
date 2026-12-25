# AI generation and credits

## Credits

Daily allowances reset at midnight UTC.

| Tier | Credits | Tutor questions | Intake requests |
|------|---------|-----------------|-----------------|
| free | 10 | 50 | 60 |
| plus | 100 | 200 | 300 |
| admin | unlimited | unlimited | unlimited |

An intake request is counted before it may call a model: starting an intake, choosing a goal and submitting answers. Resuming, skipping and invalid requests are free and stay available at the limit. Nothing is counted when no provider is configured.

`AI_RATE_LIMIT_ENABLED=false` turns limits off. Starting a course generation or content generation costs 1 credit. Module and course-wide generation cost 1 per pending lesson. A single lesson costs 1. A single request for an empty lesson gets 409 while bulk generation has its module reserved, because the bulk request will write it. Course requests are charged only once they are valid and a provider is configured. A first set of learning resources is free; replacing one costs 1.

- Enforced in: `lib/ai/rateLimit.ts`, the AI routes and `app/api/courses/diagnostic/route.ts`.
- Tested in: `lib/ai/rateLimit.test.ts` ("allows %s for %s up to %i a day"), `app/api/courses/diagnostic/route.test.ts` ("counts each request that may call a model, and no others", "lets only one of several concurrent requests take the last use"), `__tests__/integration/courses/generationReliability.test.ts` ("charges only for pending lessons in a module with mixed states", "does not charge when the lesson is already being generated"), `__tests__/integration/queue/generationRedesign.test.ts` ("refuses a single request for an empty lesson that bulk will generate"), `app/api/courses/ai/[courseId]/lessons/[lessonId]/resources/route.test.ts` ("finds the first set for free even when credits are exhausted").

## Tutor history

The provider gets the newest messages of a chat, at most 20 and 24,000 characters, starting with a user message. The current question is always sent in full. The stored chat and what the learner sees are unchanged. A chat that reaches 8 MB of message text takes no more questions; the learner is asked to start a new one.

- Enforced in: `lib/ai/services/tutorHistory.ts` and `app/api/ai/chat/route.ts`.
- Tested in: `lib/ai/services/tutorHistory.test.ts` ("keeps the newest messages within 20, starting with a user message", "stays within 24,000 characters"), `app/api/ai/chat/route.test.ts` ("asks for a new chat when the stored one is full, without using a question").

## Refunds

Course, module and course-wide generation refund credits for work that never reached the queue. A single lesson request cancelled before the provider call is refunded.

- Enforced in: `lib/queue/enqueueCharged.ts`, and the module, `generate-all` and lesson generation routes under `app/api/courses/ai/[courseId]/`.
- Tested in: `__tests__/integration/courses/generationReliability.test.ts` ("releases module reservation when rate limit blocks and refunds credits when enqueue fails"), `__tests__/integration/courses/generation.test.ts` ("returns the credit when the job cannot be queued"). No test found for the cancelled lesson refund.

## Module reservations

A bulk request reserves each module before charging, so two requests can't both pay for it. A reservation lasts 30 minutes, is renewed by the job, and is released when the job finishes or fails for good.

- Enforced in: `lib/utils/moduleStatusUpdater.ts`, `lib/queue/handlers/aiGeneration.ts`, `lib/queue/worker.ts`.
- Tested in: `__tests__/integration/queue/generationRedesign.test.ts` ("survives a long queue wait and a retry, then is released", "does nothing when the reservation belongs to someone else"), `__tests__/integration/courses/generationReliability.test.ts` ("prevents double charging on two simultaneous module generation requests").

## Lesson leases

A lesson being generated is claimed for 180 seconds; a provider call is cut off at 105. A second request gets 409, and an expired claim can be taken over. Only the request holding the claim can save. A failed regeneration leaves finished or hand-written content as it was.

- Enforced in: `lib/utils/lessonGeneration.ts`, the lesson generation route and job handler.
- Tested in: `lib/utils/lessonGeneration.test.ts` ("unlocks a generation at the lease deadline while protecting recent attempts"), `__tests__/integration/courses/generationReliability.test.ts` ("preserves completed lesson content, status, generationConfig and undo snapshot on provider failure").

## What bulk generation may touch

Only text lessons with no saved content and no video URL that nobody else is generating or refreshing. Editing the syllabus outline keeps saved content; only an explicit single-lesson regeneration replaces it.

- Enforced in: `isLessonPendingGeneration` and `pendingLessonGenerationFilter`.
- Tested in: `__tests__/integration/queue/generationRedesign.test.ts` ("leaves lessons with saved content byte-for-byte unchanged and does not charge for them", "keeps hand-written content when the syllabus outline changes").

## Lesson links

A lesson's video and file links are optional. An empty string means no link, and clears a stored one on update; removing a video link also removes its video details. A field left out of an update is unchanged. Other values must be `http` or `https` URLs. A text lesson left with neither content nor a video link is pending again.

- Enforced in: `optionalLinkUrl` in `lib/validation/commonSchemas.ts`, and the lesson routes under `app/api/courses/[id]/modules/[moduleId]/lessons/`.
- Tested in: `__tests__/integration/courses/lessonLinks.test.ts` ("saves an ordinary text edit that sends empty link fields", "leaves omitted links unchanged", "clears links and video details sent as %p").

## How a course is created

The syllabus job writes modules, lessons and module tests first, fills video lessons, and inserts the course last. Until then nothing is visible. A retry of the same job returns the course it already created, even if that course is in the trash. New courses are restricted, and the requester is instructor and owner.

- Enforced in: `ai.generate-syllabus` in `lib/queue/handlers/aiGeneration.ts`.
- Tested in: `__tests__/integration/queue/generationRedesign.test.ts` ("two overlapping attempts produce one complete course with all its children", "returns a course that is in the trash and never recreates it").

## Jobs

With `QUEUE_ENABLED=true` a worker claims jobs from MongoDB, keeps a heartbeat and reclaims stale ones. Otherwise the job runs inside the request's process.

- Enforced in: `lib/queue/worker.ts`, `lib/queue/syncShim.ts`.
- Tested in: `__tests__/integration/queue/generationRedesign.test.ts` ("does not reclaim a long-running job whose heartbeat is live"), `__tests__/integration/queue/syncShim.test.ts` ("records failures durably").

## Known limits

- Credits are not refunded when a queued job or a provider call fails.
- Jobs run without the queue don't survive a restart.
- YouTube path generation creates its course first and then its content, so a failure can leave a partial course. It has no test of its job handler.
