/**
 * @jest-environment jsdom
 */

import React from "react";
import { render, screen } from "@testing-library/react";
import CourseProgressBar, { LessonDoneMark } from "./CourseProgressBar";

describe("CourseProgressBar", () => {
  it("renders an accessible progressbar with counts and percentage", () => {
    render(
      <CourseProgressBar
        completedCount={2}
        totalCount={5}
        percent={40}
        isComplete={false}
      />
    );

    const bar = screen.getByRole("progressbar", { name: "Course progress" });
    expect(bar).toHaveAttribute("aria-valuenow", "40");
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(screen.getByText("2 of 5 lessons done")).toBeInTheDocument();
    expect(screen.getByText("40%")).toBeInTheDocument();
  });

  it("renders nothing when totalCount is 0", () => {
    const { container } = render(
      <CourseProgressBar
        completedCount={0}
        totalCount={0}
        percent={0}
        isComplete={false}
      />
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("renders an icon with screen-reader text in LessonDoneMark", () => {
    render(<LessonDoneMark />);
    expect(screen.getByText("Done")).toHaveClass("sr-only");
  });
});
