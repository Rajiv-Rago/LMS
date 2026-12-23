# Personal practice and AI usage

Pending design, decided 2026-12-19. It is not how the app behaves; see [the generation rules](../rules/ai-generation.md) and [quiz rules](../rules/quizzes-and-grading.md).

**Already in the app:** platform provider keys with daily credits for generation and a separate daily allowance for tutor questions; quizzes with automatic scoring, unlimited attempts and history; manual authoring and retakes use no credits.

**Different today:**

- There are no personal provider keys (BYOK); tutoring always uses platform keys.
- There is no Practice tab or private practice quiz. Quizzes are course assignments that appear in the gradebook.
- There is no way to flag, correct or exclude a question as a learner, or to retry only missed questions.

## Tutor and generation

- Platform credentials, generation credits and rate limits cover syllabus, module, lesson and formal assessment generation.
- Tutoring and private practice generation use the learner's selected platform allowance or personal provider key (BYOK). Show the active provider and who pays. Never switch billing sources silently.
- BYOK has no platform message allowance. Provider and infrastructure limits still apply. Keep keys private and out of logs, chats and shared copies.
- Track usage separately. Set commercial allowances and pricing after measuring costs. Manual authoring and automatically scored retakes require no AI credits.

## First release

Each course has a private Practice tab. Generate a quiz there or in tutor chat. Default to course material and let learners select lessons, conversation context, uploaded references or general model knowledge. Show the selected sources before sending content to the provider.

Save the quiz independently and link to it from chat. Deleting chat leaves quizzes intact. List quizzes by course with topic, status, attempts and best score. Support resume, unlimited attempts, explanations, history and retrying missed questions. Let learners flag, correct or exclude faulty questions.

Keep practice out of the syllabus, gradebook, teacher views and course copies. Only the learner can access their quizzes and attempts, including in classrooms.

## Later

Explore flashcards, spaced repetition, adaptive practice, cross-course review and targeted quizzes based on recurring mistakes. Defer subscription billing and credit purchases.
