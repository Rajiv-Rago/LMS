/** @jest-environment jsdom */
import { act, render, screen } from "@testing-library/react";
import QuizTimer from "./QuizTimer";

describe("QuizTimer", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("tracks the deadline from wall-clock time without drifting under throttled intervals", () => {
    const onTimeUp = jest.fn();
    jest.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));

    render(<QuizTimer initialSeconds={120} onTimeUp={onTimeUp} />);
    expect(screen.getByText("2:00")).toBeInTheDocument();

    // Simulate a backgrounded tab where wall clock jumps 95 seconds before the next tick
    jest.setSystemTime(new Date("2026-06-01T12:01:35.000Z"));
    act(() => {
      jest.advanceTimersByTime(250);
    });

    expect(screen.getByText("0:25")).toBeInTheDocument();
    expect(onTimeUp).not.toHaveBeenCalled();

    // Jump past deadline: fires onTimeUp exactly once
    jest.setSystemTime(new Date("2026-06-01T12:02:05.000Z"));
    act(() => {
      jest.advanceTimersByTime(1000);
    });

    expect(screen.getByText("0:00")).toBeInTheDocument();
    expect(onTimeUp).toHaveBeenCalledTimes(1);
  });

  it("calls the latest onTimeUp callback without resetting the deadline across re-renders", () => {
    const firstCallback = jest.fn();
    const latestCallback = jest.fn();
    jest.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));

    const { rerender } = render(
      <QuizTimer initialSeconds={10} onTimeUp={firstCallback} />
    );

    act(() => {
      jest.advanceTimersByTime(4000);
    });
    expect(screen.getByText("0:06")).toBeInTheDocument();

    rerender(<QuizTimer initialSeconds={10} onTimeUp={latestCallback} />);

    act(() => {
      jest.advanceTimersByTime(6000);
    });

    expect(firstCallback).not.toHaveBeenCalled();
    expect(latestCallback).toHaveBeenCalledTimes(1);
  });
});
