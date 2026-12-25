/**
 * @jest-environment jsdom
 */

import React from "react";
import { render, screen } from "@testing-library/react";
import { ToastProvider } from "./Toast";
import { useToast } from "@/lib/hooks/useToast";

function TriggerToast() {
  const toast = useToast();
  return (
    <button type="button" onClick={() => toast.info("Saved")}>
      Show toast
    </button>
  );
}

describe("ToastProvider", () => {
  it("positions toasts at the top clear of the header on mobile and bottom-right on desktop", () => {
    const { container } = render(
      <ToastProvider>
        <TriggerToast />
      </ToastProvider>
    );

    const liveRegion = container.querySelector('[aria-live="polite"]');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.className).toContain(
      "top-[calc(4rem+env(safe-area-inset-top)+0.5rem)]"
    );
    expect(liveRegion?.className).toContain("bottom-auto");
    expect(liveRegion?.className).toContain("lg:top-auto");
    expect(liveRegion?.className).toContain("lg:bottom-4");
    expect(screen.getByRole("button", { name: "Show toast" })).toBeInTheDocument();
  });
});
