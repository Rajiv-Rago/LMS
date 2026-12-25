import type { AIMessage } from "../types";
import { isConversationFull, MAX_STORED_CHAT_BYTES, windowTutorHistory } from "./tutorHistory";

const conversation = (count: number, size = 10): AIMessage[] =>
  Array.from({ length: count }, (_, i) => ({
    role: (count - i) % 2 ? "user" : "assistant",
    content: `${i}:`.padEnd(size, "x"),
  }));
const chars = (messages: AIMessage[]) => messages.reduce((sum, m) => sum + m.content.length, 0);

describe("windowTutorHistory", () => {
  it("keeps a short conversation whole", () => {
    const messages = conversation(5);
    expect(windowTutorHistory(messages)).toEqual(messages);
  });

  it("keeps the newest messages within 20, starting with a user message", () => {
    const messages = conversation(41);
    const original = structuredClone(messages);
    const window = windowTutorHistory(messages);
    expect(window).toEqual(messages.slice(-19));
    expect(window[0].role).toBe("user");
    expect(messages).toEqual(original);
  });

  it("stays within 24,000 characters", () => {
    const window = windowTutorHistory(conversation(21, 5000));
    expect(window).toHaveLength(3);
    expect(chars(window)).toBeLessThanOrEqual(24_000);
    expect(window[0].role).toBe("user");
  });

  it("allows exactly 24,000 characters", () => {
    expect(windowTutorHistory(conversation(3, 8000))).toHaveLength(3);
  });

  it("always sends the current question in full", () => {
    const messages: AIMessage[] = [...conversation(2), { role: "user", content: "q".repeat(30_000) }];
    expect(windowTutorHistory(messages)).toEqual([messages[2]]);
  });
});

it("reports a stored conversation as full at the size cap", () => {
  expect(isConversationFull([{ content: "x".repeat(MAX_STORED_CHAT_BYTES - 1) }])).toBe(false);
  expect(isConversationFull([{ content: "学".repeat(Math.ceil(MAX_STORED_CHAT_BYTES / 3)) }])).toBe(true);
});
