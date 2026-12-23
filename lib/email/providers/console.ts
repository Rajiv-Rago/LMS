import { logger } from "@/lib/logger";
import type { EmailProvider, EmailMessage, SendResult } from "../types";

export class ConsoleEmailProvider implements EmailProvider {
  async send(message: EmailMessage): Promise<SendResult> {
    // The recipient is left out: addresses don't belong in logs
    logger.info("Email sent (console provider)", {
      subject: message.subject,
    });
    return { success: true };
  }
}
