/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import CourseCard from "./CourseCard";

describe("CourseCard", () => {
  const baseProps = {
    courseId: "course-1",
    title: "Linear Algebra",
    description: "Vectors and matrices",
    creatorName: "Alex",
    badges: [{ label: "Created", tone: "indigo" as const }],
    progress: {
      completedCount: 1,
      totalCount: 4,
      percent: 25,
      isComplete: false,
      continueLesson: { moduleId: "mod-1", lessonId: "les-2", title: "Matrices" },
      lastVisitedAt: "2026-12-26T00:00:00.000Z",
    },
    onDelete: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("stretches the title link over the card while keeping menu and Continue above it without nested interactives", () => {
    render(<CourseCard {...baseProps} />);

    const card = screen.getByRole("article");
    expect(card.className).toContain("relative");

    const titleLink = screen.getByRole("link", { name: "Linear Algebra" });
    expect(titleLink).toHaveAttribute("href", "/courses/course-1/overview");
    expect(titleLink.className).toContain("after:absolute");
    expect(titleLink.className).toContain("after:inset-0");

    const menuButton = screen.getByRole("button", {
      name: "Course actions for Linear Algebra",
    });
    expect(menuButton.closest("a")).toBeNull();
    expect(menuButton.parentElement?.className).toContain("z-10");

    const continueLink = screen.getByRole("link", { name: "Continue" });
    expect(continueLink).toHaveAttribute(
      "href",
      "/courses/course-1/modules/mod-1/lessons/les-2"
    );
    expect(continueLink.closest("a")).toBe(continueLink);
    expect(continueLink.parentElement?.className).toContain("z-10");
  });

  it("elevates the card z-index while its menu is open, returns focus on Escape, and closes when tabbing out", () => {
    render(
      <div>
        <CourseCard {...baseProps} />
        <button type="button">Outside target</button>
      </div>
    );

    const card = screen.getByRole("article");
    const menuButton = screen.getByRole("button", {
      name: "Course actions for Linear Algebra",
    });
    const outsideButton = screen.getByRole("button", { name: "Outside target" });

    expect(card.className).not.toContain("z-30");

    // Open menu
    fireEvent.click(menuButton);
    expect(card.className).toContain("z-30");
    const deleteButton = screen.getByRole("button", { name: "Delete" });

    // Moving focus inside the menu keeps it open
    fireEvent.blur(menuButton, { relatedTarget: deleteButton });
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();

    // Pressing Escape closes the menu and returns focus to the trigger button
    deleteButton.focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(menuButton).toHaveFocus();
    expect(card.className).not.toContain("z-30");

    // Reopen and tab out to an outside element -> closes menu
    fireEvent.click(menuButton);
    const deleteButtonAgain = screen.getByRole("button", { name: "Delete" });
    fireEvent.blur(deleteButtonAgain, { relatedTarget: outsideButton });
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });
});
