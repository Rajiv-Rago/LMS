# Personal course sharing

Pending design, decided 2026-12-19. It is not how the app behaves; see [the access rules](../rules/access.md).

**Already in the app:** courses start restricted; they can be made unlisted (direct link) or published (listed and searchable); editors can invite accounts by email.

**Different today:**

- The catalog is open to everyone, including signed-out visitors, not only admins.
- An invitation gives view-only access to the original, not an independent copy.
- People enrol in public courses; there are no personal copies, republish permission or fork credit.

## First release

Courses start private. Creators can invite specific accounts or choose wider visibility.

- **Unlisted** courses are accessible by direct link and never appear in Community Library listings or search.
- **Public** courses are accessible by direct link and appear in the searchable Community Library.

During development, only admins can browse or search the Community Library. Hide its navigation for everyone else and enforce the same restriction on the page and API. Keep this restriction until an explicit rollout decision. Direct links and private invitations work independently of library access.

Adding a public or unlisted course or accepting a private invitation creates an independent personal copy. The learner can edit it without affecting the source. Private drafts, study history, submissions and AI conversations stay with their owner. Copying does not enroll anyone in a class.

Only the original creator can grant permission to republish. Leave that permission off by default. When someone republishes a copy, show “Forked from [original course] by [original creator]” alongside the current publisher. Preserve that credit through later forks. Link to the source only when the viewer has access.

Edits to the source never change existing copies. The first release has no update notifications or import controls.

## Later: optional updates

When the creator publishes a newer version, notify eligible copy owners. Let them review changes and choose whether to import them or keep their current version. Preserve study history and flag conflicts with local edits before applying changes. Never sync automatically.
