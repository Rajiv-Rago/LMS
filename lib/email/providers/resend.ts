import { env } from "@/lib/env";
import type { EmailProvider, EmailMessage, SendResult } from "../types";

export class ResendEmailProvider implements EmailProvider {
  async send(message: EmailMessage): Promise<SendResult> {
    try {
      // Loaded only when EMAIL_PROVIDER=resend
      const { Resend } = await import("resend");

      const resend = new Resend(env.RESEND_API_KEY!);

      // Resend reports a rejected message in the result instead of throwing
      const { error } = await resend.emails.send({
        from: env.EMAIL_FROM_ADDRESS || "noreply@example.com",
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
      });

      return error
        ? { success: false, error: error.message }
        : { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
