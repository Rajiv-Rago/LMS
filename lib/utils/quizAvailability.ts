import type { IAssignment } from "@/lib/models/Assignment";

type AvailabilityFields = Pick<IAssignment, "assignmentType"> & {
  questions?: unknown[];
};

export function isEmptyQuiz(assignment: AvailabilityFields): boolean {
  return assignment.assignmentType === "quiz" && !assignment.questions?.length;
}

/**
 * Whether anyone but an editor may see the assignment. A quiz with no questions
 * counts as unpublished, whatever is stored.
 */
export function isPublishedForLearners(
  assignment: AvailabilityFields & { isPublished?: boolean }
): boolean {
  return Boolean(assignment.isPublished) && !isEmptyQuiz(assignment);
}

/** The query form of isPublishedForLearners */
export function publishedForLearnersFilter() {
  return {
    isPublished: true,
    $nor: [
      { assignmentType: "quiz" as const, "questions.0": { $exists: false } },
    ],
  };
}

export const EMPTY_QUIZ_PUBLISH_ERROR =
  "Add at least one question before publishing this quiz";
