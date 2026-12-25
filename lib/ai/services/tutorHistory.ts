import type { AIMessage } from "../types";

export const MAX_HISTORY_MESSAGES = 20;
export const MAX_HISTORY_CHARS = 24_000;
/** Keeps a stored conversation well under MongoDB's 16 MB document limit. */
export const MAX_STORED_CHAT_BYTES = 8_000_000;

/**
 * The part of a conversation sent to the provider: the newest messages within
 * both limits, starting with a user message. The last message is the current
 * question and is always included whole.
 */
export function windowTutorHistory(messages: AIMessage[]): AIMessage[] {
  let start = messages.length;
  let chars = 0;

  while (start > 0 && messages.length - start < MAX_HISTORY_MESSAGES) {
    chars += messages[start - 1].content.length;
    if (chars > MAX_HISTORY_CHARS && start < messages.length) break;
    start--;
  }

  while (start < messages.length - 1 && messages[start].role !== "user") start++;

  return messages.slice(start);
}

export function isConversationFull(messages: { content: string }[]): boolean {
  let bytes = 0;
  for (const message of messages) bytes += Buffer.byteLength(message.content);
  return bytes >= MAX_STORED_CHAT_BYTES;
}
