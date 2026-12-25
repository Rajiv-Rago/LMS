import mongoose, { Document, Model } from "mongoose";

/** One learner's progress on one lesson. Only that learner may see it. */
export interface ILessonProgress extends Document {
  user: mongoose.Types.ObjectId;
  course: mongoose.Types.ObjectId;
  lesson: mongoose.Types.ObjectId;
  /** When the lesson was first marked done; absent while it isn't done */
  completedAt?: Date;
  lastVisitedAt?: Date;
}

type LessonProgressModel = Model<ILessonProgress>;

const lessonProgressSchema = new mongoose.Schema<ILessonProgress, LessonProgressModel>({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  course: { type: mongoose.Schema.Types.ObjectId, ref: "Course", required: true },
  lesson: { type: mongoose.Schema.Types.ObjectId, ref: "Lesson", required: true },
  completedAt: { type: Date },
  lastVisitedAt: { type: Date },
});

lessonProgressSchema.index({ user: 1, lesson: 1 }, { unique: true });
lessonProgressSchema.index({ user: 1, course: 1 });
// For removing progress when a lesson is deleted or a course is purged
lessonProgressSchema.index({ course: 1, lesson: 1 });

const LessonProgress =
  (mongoose.models.LessonProgress as LessonProgressModel) ||
  mongoose.model<ILessonProgress, LessonProgressModel>("LessonProgress", lessonProgressSchema);

export default LessonProgress;
