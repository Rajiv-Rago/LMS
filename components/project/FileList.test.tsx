/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";
import FileList from "./FileList";

jest.mock("@/lib/hooks/useConfirm", () => ({
  useConfirm: () => jest.fn().mockResolvedValue(true),
}));

describe("FileList", () => {
  it("renders file links as downloads without target=_blank", () => {
    render(
      <FileList
        courseId="course-1"
        assignmentId="assign-1"
        canDelete={false}
        files={[
          {
            id: "f1",
            filename: "uuid-1.html",
            originalName: "index.html",
            url: "/api/files/submissions/507f1f77bcf86cd799439011/uuid-1.html",
            mimeType: "text/html",
            size: 128,
            uploadedAt: "2026-01-01T00:00:00.000Z",
          },
        ]}
      />
    );

    const nameLink = screen.getByRole("link", { name: "index.html" });
    expect(nameLink).toHaveAttribute(
      "href",
      "/api/files/submissions/507f1f77bcf86cd799439011/uuid-1.html"
    );
    expect(nameLink).toHaveAttribute("download", "index.html");
    expect(nameLink).not.toHaveAttribute("target");
  });

  it("renders a custom empty message when no files are present", () => {
    render(
      <FileList
        courseId="course-1"
        assignmentId="assign-1"
        canDelete={false}
        emptyMessage="No files submitted"
        files={[]}
      />
    );

    expect(screen.getByText("No files submitted")).toBeInTheDocument();
  });
});
