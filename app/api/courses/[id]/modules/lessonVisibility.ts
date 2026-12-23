export const NON_EDITOR_LESSON_EXCLUDED_FIELDS = [
  "aiContext",
  "previousContent",
  "previousKeyTakeaways",
  "previousSources",
  "previousLearningResources",
  "generationConfig",
  "lessonOutline",
  "resourceRefreshStartedAt",
] as const;

export const NON_EDITOR_LESSON_SELECT = NON_EDITOR_LESSON_EXCLUDED_FIELDS.map(
  (field) => `-${field}`
).join(" ");

export function stripEditorOnlyLessonFields(
  lesson: Record<string, unknown>
): Record<string, unknown> {
  const sanitized = { ...lesson };
  for (const field of NON_EDITOR_LESSON_EXCLUDED_FIELDS) {
    delete sanitized[field];
  }
  return sanitized;
}
