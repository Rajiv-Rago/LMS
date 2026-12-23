import Enrollment from "@/lib/models/Enrollment";
import { JWTPayload } from "./types";
import { ICourse } from "@/lib/models/Course";

export interface CoursePermissions {
  isInstructor: boolean;
  isEnrolled: boolean;
  isOwner: boolean;
  isAdmin: boolean;
  isSharedWith: boolean;
  canEdit: boolean;
  canView: boolean;
}

export function canReadCourseAssignments(
  perms: Pick<CoursePermissions, "canEdit" | "isEnrolled" | "isSharedWith"> | null | undefined
): boolean {
  return Boolean(perms && (perms.canEdit || perms.isEnrolled || perms.isSharedWith));
}

function resolveId(field: unknown): string {
  if (field && typeof field === "object" && "_id" in field) {
    return (field as { _id: { toString(): string } })._id.toString();
  }
  return String(field);
}

export async function getCoursePermissions(
  course: ICourse,
  user: JWTPayload | null,
  /** Pass when enrolment was already loaded in bulk, to skip a query */
  knownEnrollment?: boolean
): Promise<CoursePermissions> {
  if (!user) {
    const canView =
      (course.accessLevel === "published" || course.accessLevel === "unlisted") &&
      !course.moderationRemovedAt;
    return {
      isInstructor: false,
      isEnrolled: false,
      isOwner: false,
      isAdmin: false,
      isSharedWith: false,
      canEdit: false,
      canView,
    };
  }

  const isInstructor = resolveId(course.instructor) === user.userId;
  const isOwner = course.owner ? resolveId(course.owner) === user.userId : false;
  const isAdmin = user.role === "admin";
  const isSharedWith =
    course.sharedWith?.some((id) => id.toString() === user.userId) ?? false;
  const isEnrolled =
    knownEnrollment ?? (await Enrollment.isEnrolled(course._id, user.userId));

  const canEdit = isInstructor || isOwner || isAdmin;
  const isAccessible =
    (course.accessLevel === "published" || course.accessLevel === "unlisted") &&
    !course.moderationRemovedAt;
  const canView = canEdit || isEnrolled || isSharedWith || isAccessible;

  return {
    isInstructor,
    isEnrolled,
    isOwner,
    isAdmin,
    isSharedWith,
    canEdit,
    canView,
  };
}
