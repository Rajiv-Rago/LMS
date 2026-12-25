# V1 interface, legal and telemetry plan

Agreed in outline on 2026-12-25; see [Decisions](#decisions). Pending design, not current behaviour. It extends the [V1 scope](v1-scope.md); nothing here has been started.

## 1. Interface

**Goal:** a new learner always knows what to do next, what it costs and whether it worked.

Findings come from an automated review of the running app with test data. It could not see a successful generation, because no AI key was available.

### Fix for V1

| # | Item | Size | Done when |
|---|---|---|---|
| U1 | Show steps in course creation | M | The first button says "Continue", each step shows "Step 1 of 3", and there is one creation form, not two |
| U2 | Rewrite the plan review in plain words | S | No planner notes such as "Not established"; empty sections are hidden |
| U3 | Keep the learner's answers when generation fails | M | Topic and answers stay on screen with a retry button |
| U4 | Ask before the first lesson generation uses a credit | S | Opening an empty lesson shows a button with its cost, or bulk generation is offered |
| U5 | One "Continue" card and a "Next up" step | M | The dashboard opens the right lesson, and each lesson ends with the next one; builds on Sprint 1 progress |
| U6 | Show who can see a course | S | Private, link-only or public appears on cards and the overview |
| U7 | Make overview lessons clickable | S | Every lesson name opens its lesson |
| U8 | Warn about unanswered questions before submitting | S | The dialog states how many are blank |
| U9 | Accessibility fixes | M | The share dialog works by keyboard; footer contrast, form labels and page headings pass the automated check |
| U10 | Keep the tutor button off dialogs, buttons and lesson text | S | Checked on a small phone and a desktop |
| U11 | Use learner words, not classroom words | S | One agreed list: course, module, lesson, check, progress |
| U12 | Landing page shows the product | M | A real example lesson is readable without an account; the empty "Join learners" section is gone |

### Later

Friendlier session names in settings, consistent page widths, in-app form messages, softer quiz result wording, "New personal best" on a tie, singular and plural counts.

## 2. Legal and compliance

**Goal:** the published documents match what the app does, and the owner's registrations are in place.

This is a working list, not legal advice. For now the owner drafts the pages with AI help. A lawyer reviews them before payments or open sign-ups, whichever comes first; until then the pages keep their draft markers.

| # | Item | Size | Done when |
|---|---|---|---|
| L1 | Data map | M | One table lists each kind of personal data, why it is kept, where it goes, for how long, and what export and deletion do |
| L2 | Make export and deletion follow the data map | M | Every row is covered by a test |
| L3 | Update the Privacy Policy | S | It names every provider the live site uses, including web search, and describes learner profiles and telemetry |
| L4 | Update the Terms | S | Age rule, credits and personalized shared courses are covered; billing waits for payments |
| L5 | Retention periods | M | Logs and AI records are removed on a stated schedule |
| L6 | Record which version of the terms each person accepted | S | Version and date are stored, and material changes ask again |
| L7 | Owner's registrations and contacts | Owner | Privacy authority registration or exemption, data protection officer, and a monitored support mailbox; copyright agent decided separately |
| L8 | Provider agreements | Owner | Data processing terms, training use and storage region are recorded for each provider |
| L9 | Lawyer review, before payments or open sign-ups | Owner | Draft markers are removed from the three pages |

**Checks on registration (2026-12-25):**

- **Philippines:** [NPC Circular 2022-04](https://privacy.gov.ph/wp-content/uploads/2023/05/Circular-2022-04.pdf) sets thresholds for registration, and is summarised as requiring it in all cases for systems that profile people or make automated decisions. The intake builds a learner profile, so ask whether this applies. Organisations below the thresholds file a declaration of exemption.
- **United States:** the takedown page describes the DMCA process. Registering an agent [with the Copyright Office](https://www.copyright.gov/dmca-directory/faq.html) is optional, has a small fee and is renewed every three years. Decide before opening public publishing to strangers; it isn't needed for the private test.

## 3. Telemetry

**Goal:** learn which early behaviours go with finishing and learning, so we know what to encourage.

### Questions

1. Where do people stop: intake, first lesson, second lesson, or later?
2. Do people who practise, take checks, use the tutor or study on several days finish more often?
3. Do shorter courses that fit the stated time get finished more?
4. Do checks show that people learned, not only that they finished?

### What counts as success

| Measure | Definition |
|---|---|
| Activated | Marked a first lesson done within 24 hours of creating a course |
| Returned | Studied on another day within 7 days |
| Finished | All published lessons done |
| Learned | Better score on a module's check than on its first attempt, or a passing score on a short review a week later |

"Finished" alone is a weak goal: someone can press "done" without learning. "Learned" depends on real module checks, planned for Sprint 2.

### Events

Recorded on the server, in the app's own database, only when something meaningful happens:

`course_created`, `lesson_opened`, `lesson_done`, `lesson_undone`, `practice_answer_opened`, `check_started`, `check_finished`, `tutor_asked`, `resource_opened`, `lesson_regenerated`, `course_finished`, `generation_failed`

Each has a time, learner, course and lesson, plus a few fixed facts: course length, stated time, depth, check score, and AI cost where it applies.

**Not recorded:** what people type, lesson text, tutor messages, IP addresses, mouse movement, screen recordings, or time on page.

### Rules

1. Telemetry never holds free text.
2. It is used to improve Kantigo, and is never sold or shared for advertising.
3. Optional events are recorded only after the learner opts in, and the choice can be changed in settings. Progress and allowance records stay, because features need them.
4. Events are included in export and deleted with the account.
5. Raw events are kept for 12 months; only totals that can't identify anyone are kept longer.
6. Recording an event never slows down or breaks the learner's action.
7. Recording starts only once the Privacy Policy describes it.

### Reading the results

- **Compare fairly.** Use behaviour from the first 7 days to look at what happened afterwards. Otherwise finishers look more active only because they stayed longer.
- **A link isn't a cause.** Motivated people may practise more and finish more. To learn whether a behaviour helps, change something for half the learners and compare.
- **Small numbers mislead.** With 5–10 testers, watch and interview people. Look for patterns after about 100 started courses, and run comparisons later still.

Published research gives starting guesses, not answers. In one [review of studies](https://arxiv.org/pdf/1711.06349), early activity is studied as a predictor of completion, and [EPFL researchers](https://infoscience.epfl.ch/record/218657) looked at how regular study relates to results.

| # | Item | Size | Done when |
|---|---|---|---|
| T1 | Event store and one recording function | M | Rules 1, 4, 5 and 6 are tested |
| T2 | Record the events above | M | A full walk through a course produces the expected list |
| T3 | Opt-in, with a setting to change it | S | Rule 3 holds |
| T4 | Owner's report | M | Shows the four success measures, where people stop, and AI cost per learner |
| T5 | First behaviour comparison | S | Run after about 100 started courses |

T1–T4 replace item 3.4 in the V1 scope.

## Proposed order

1. **Sprint 1:** as agreed. "Done" marks store their time, so early progress isn't lost.
2. **Sprint 2:** add L1 and L3, then T1–T3, beside the course quality work. Recording starts only when the policy and opt-in are live.
3. **Before testers:** L2.
4. **Sprint 3:** the interface list, L4–L6 and T4.
5. **Before strangers join:** L7–L9.

## Decisions

| Date | Decision |
|---|---|
| 2026-12-25 | V1 is for people aged 18 or over |
| 2026-12-25 | Keep the intake, with a visible "Skip" |
| 2026-12-25 | A lesson asks before it uses a credit |
| 2026-12-25 | Telemetry is off until the learner opts in |
| 2026-12-25 | The owner drafts the legal pages with AI help; a lawyer reviews them before payments or open sign-ups |
| 2026-12-25 | Events go in the app's own database, not an analytics service |
