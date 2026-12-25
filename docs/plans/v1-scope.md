# V1 scope and plan

Draft for discussion, started 2026-12-25. This is a pending design, not how the app behaves; current behaviour is in [the business rules](../rules/README.md). Sprint 1 is built; later sprints haven't started.

**Decided:** V1 is for solo learners, Sprint 1 is agreed, and V1 is built around AI-made courses. **Everything else is a proposal** until it moves to [Decisions](#decisions).

Interface, legal and telemetry work is planned in [v1-interface-legal-telemetry.md](v1-interface-legal-telemetry.md).

## What V1 is

One person teaches themselves one topic:

> enter a topic → answer a short intake → get a private course → read a lesson and practise → mark it done → check understanding → come back and resume

V1 is ready for its first testers when a new learner can do all of that on a phone or a computer without help.

A solo learner can already ask a general chatbot for a course. Kantigo has to be better at three things: fitting the learner, making them practise, and remembering where they are.

**Scope rule:** work that doesn't break this loop, lose or expose data, or cost money goes on the "later" list.

## How good each part is today

| Part | Today | Evidence | Proposal |
|---|---|---|---|
| Sign-up, sign-in, email verification | Works | Code, tests | Keep |
| Course creation from a topic | Works; the plan ignores the learner's available time | Code | Improve |
| Intake | Tests knowledge; doesn't ask about time, materials or intended result. It can end early and misjudge level | Code, trial courses | Improve |
| Syllabus | Fairly personal: 45/100 | Eval baseline | Improve after lessons |
| Lessons | Detailed (71/100), less personal (52/100), little practice (32/100) | Eval baseline | Improve first |
| Module tests | Created without questions; the course creator can't take quizzes | Code, documented limits | Fix |
| Progress and resume | Doesn't exist | Code | Build |
| Dashboard | Shows courses the user created, not ones they joined | Code | Improve |
| Tutor | Works on course content; quality not evaluated | Code | Keep, evaluate later |
| Lesson editing | An ordinary save can fail without a message | Reproduced | Fix |
| Course preview | Signed-out visitors are sent to sign-in; two buttons lead to a missing page | Reproduced (the second button from code) | Fix |
| Quiz on a phone | The tab bar covers "Submit Quiz" | Reproduced | Fix |
| Terms, privacy, DMCA, reporting, moderation | Built; wording not reviewed for this plan | Code | Review before launch |
| Payments | Not built | Code | After people return |

Eval scores come from a small sample written and judged by Claude Sonnet, not the live model. Use them to compare versions, not as grades. The detail score partly depends on length, and the practice score varies between runs. No person has checked the scores yet.

## Keep, hide, later

**Keep:** topic-to-course generation, intake, lessons, tutor, learning resources, module checks, sharing by link or email.

**Hide from navigation, keep the code:** gradebook, grades, standard and project assignments, blank courses, model and provider pickers, YouTube paths, and Explore until there are about 10 strong example courses.

**Later:** personal course copies and republishing ([course sharing](course-sharing.md)), the Practice tab and personal provider keys ([personal practice](personal-practice.md)), flashcards, spaced repetition, classroom features, payments beyond one paid plan.

## Business rules

Each proposed rule moves to `docs/rules/` in the same commit as the code that makes it true.

### Kept as they are

- New courses are private (`restricted`). The person who generates one is its instructor and owner.
- Unlisted and published courses can be read without signing in. Drafts stay hidden from everyone but editors.
- Shared users can read and use the tutor, but can't edit or generate.
- Generating, using the tutor and publishing need a verified email.
- Free accounts own up to 5 courses outside the trash.
- Regenerating never replaces saved content unless the learner asks for that lesson.
- Quiz attempts are unlimited, and answers stay hidden until submission.

### Proposed for V1

**Progress**

1. A learner can mark any lesson they can read as done, and undo it. This includes their own courses.
2. Progress is private to the learner. Course editors don't see it in V1.
3. "Continue" opens the first lesson not marked done, starting from the last one visited. If there is none, it looks again from the beginning.
4. A course is complete when all published lessons are done. Checks are encouraged, not required.
5. Regenerating or editing a lesson keeps its done mark. Deleting a lesson removes it from the total.
6. Progress is part of account export and deletion.

**Module checks**

7. The person who created a course can take its checks without enrolling. This changes a current rule.
8. While taking a check, creators see it as a learner does, without answers.
9. A creator's attempts are private practice and never appear in a gradebook.
10. A check without questions is never shown to learners.
11. Check questions come from the module's lessons, so a check becomes available once those lessons exist.

**Personalization**

12. What the learner types about goals, tools, time and constraints reaches every lesson, not only the syllabus.
13. Lessons state only what the learner told us or showed in the intake.
14. Every lesson has at least one exercise with an answer or a way to check it.
15. Course length follows the time the learner says they have.
16. A lesson that was cut off is never saved as finished.
17. Before sharing a personalized course, the owner is warned that lessons may mention what they told us. *(Needs a decision: warn, or remove those details.)*

**Allowances**

18. Work that fails through no fault of the learner doesn't use up credits.
19. Allowances are monthly rather than daily. *(Needs a decision, after measuring cost.)*

## Open questions

| # | Question | Recommendation |
|---|---|---|
| 1 | Which first audience? | People learning a skill for work. They have a deadline and a reason to pay |
| 3 | Module checks: reuse quizzes or build the Practice tab? | Reuse quizzes with rules 7–11 |
| 4 | When are check questions written? | When the learner opens the check, so unused ones cost nothing |
| 5 | Which AI provider and model? | One fixed, paid, low-cost model with a spending limit, tested with the evals |
| 6 | Personal details in shared courses? | Warn in V1 |
| 7 | Credits: daily or monthly, and how many? | Monthly; set the number after measuring cost per course |
| 8 | Price? | Test $8–12 a month once people return without being asked |

## Implementation plan

Sizes are relative: S is a contained fix, M touches several files, L needs its own design first.

### Sprint 1: the learning loop works

**Goal:** a learner can create a course, move through its lessons, leave and pick up where they stopped.

| # | Item | Size | Done when |
|---|---|---|---|
| 1.1 | Save lessons that have no video or file link | S | An ordinary edit saves, and any failure shows a message |
| 1.2 | Fix the "Edit Course" and "Continue Learning" links | S | Both open an existing page |
| 1.3 | Keep the phone tab bar clear of page actions | S | "Submit Quiz" can be seen and pressed on a small phone |
| 1.4 | Open public course previews without signing in | S | Published and unlisted previews open; private pages still need sign-in |
| 1.5 | Mark lessons as done | M | Rules 1, 2, 5 and 6 hold and are tested |
| 1.6 | Resume and course progress | M | Rules 3 and 4 hold; depends on 1.5 |
| 1.7 | Show joined courses on the dashboard | S | Created and joined courses appear with progress; depends on 1.6 |
| 1.8 | Hide checks that have no questions | S | Rule 10 holds for new and existing courses |
| 1.9 | Account and allowance safeguards | M | Agreed separately with the owner |

**Order:** 1.1–1.4 and 1.8 first, then 1.9, then 1.5 → 1.6 → 1.7.

**Sprint check:** production build passes, and the whole loop is walked through on a phone and a computer.

### Sprint 2: courses worth finishing

**Goal:** lessons clearly beat the current version on personalization and practice.

| # | Item | Size | Done when |
|---|---|---|---|
| 2.1 | Owner's review of the golden examples | S | Agreement with the judge is recorded |
| 2.2 | Choose the live model and add it to the evals | M | A baseline exists for the model learners get |
| 2.3 | Lessons use the learner's words, include practice and avoid invented claims | M | Rules 12–14; evals prefer the new version |
| 2.4 | Intake asks for time and keeps what was typed | M | Rule 15; the course plan follows the stated time |
| 2.5 | Detect cut-off lessons | S | Rule 16 |
| 2.6 | Module checks with AI-written questions that creators can take | L | Rules 7–11 |
| 2.7 | Link to checks from the course page | S | A learner reaches every available check without typing an address |
| 2.8 | Hide creating a course by hand | S | "New course" always starts from a topic; existing courses still open |

### Sprint 3: ready for testers

**Goal:** 5–10 people can use it without the owner stepping in.

| # | Item | Size | Done when |
|---|---|---|---|
| 3.1 | Generation recovers after a restart, and failures return credits | M | Rule 18 |
| 3.2 | Hide what V1 doesn't use | S | Navigation contains only the learner loop |
| 3.3 | Sharing warning for personalized courses | S | Rule 17 |
| 3.4 | Basic counts, recorded on the server | M | Sign-ups, first course, first lesson done, returns and AI cost per learner are visible |
| 3.5 | Production settings, backup restore, uptime alert | M | [Operations checks](../launch/OPERATIONS_SPEC.md) pass |

The privacy page says the site runs no client-side analytics, so counts come from the server. Review that page if anything new is recorded.

### After Sprint 3

1. **Private test:** 5–10 people. Move on when most finish a lesson and some return without being asked.
2. **Security review, then a free launch** to the chosen audience, with strong public example courses.
3. **Payments** once people come back ([payments spec](../launch/PAYMENTS_SPEC.md)).

This plan sets product scope. The July [launch roadmap](../LAUNCH_READINESS_ROADMAP.md) still covers legal, operations, security and payments, but its "missing" list is out of date: legal pages, email verification, reporting, moderation and security headers now exist.

## Decisions

| Date | Decision |
|---|---|
| 2026-12-25 | V1 is for solo learners |
| 2026-12-25 | Agree the scope before starting any of it |
| 2026-12-25 | Sprint 1 items 1.1–1.9 agreed and added to the project tracker |
| 2026-12-25 | "Done" means the learner presses a button; no scroll or time tracking |
| 2026-12-25 | A course is complete when every published lesson is done; checks are encouraged, not required |
| 2026-12-25 | Progress is private to the learner |
| 2026-12-26 | V1 focuses on AI-made courses: creating by hand is hidden, AI writes check questions, and the course page links to checks |
