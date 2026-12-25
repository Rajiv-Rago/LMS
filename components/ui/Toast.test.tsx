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
  it("positions toasts above the mobile bottom nav and at bottom-4 on desktop", () => {
    const { container } = render(
      <ToastProvider>
        <TriggerToast />
      </ToastProvider>
    );

    const liveRegion = container.querySelector('[aria-live="polite"]');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.className).toContain(
      "bottom-[calc(4rem+env(safe-area-inset-bottom)+1rem)]"
    );
    expect(liveRegion?.className).toContain("lg:bottom-4");
    expect(screen.getByRole("button", { name: "Show toast" })).toBeInTheDocument();
  });
});
