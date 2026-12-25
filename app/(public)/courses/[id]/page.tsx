import { Metadata } from "next";
import { dbConnect } from "@/lib/db";
import Course from "@/lib/models/Course";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import CoursePreview from "./CoursePreview";

interface Props {
  params: Promise<{ id: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;

  try {
    await dbConnect();
    const course = await Course.findById(id).populate("instructor", "name");

    if (!course || !(await getCoursePermissions(course, null)).canView) {
      return { title: "Course Not Found" };
    }

    const title = `${course.title} | Kantigo`;
    const description = course.description.slice(0, 150);

    return {
      // Absolute base for the share image. Read when the page is requested,
      // so it doesn't depend on the build environment.
      ...(process.env.APP_URL && { metadataBase: new URL(process.env.APP_URL) }),
      title,
      description,
      openGraph: {
        title: course.title,
        description,
        type: "website",
      },
    };
  } catch {
    return { title: "Course Not Found" };
  }
}

export default async function CourseDetailPage({ params }: Props) {
  const { id } = await params;

  return <CoursePreview courseId={id} />;
}
