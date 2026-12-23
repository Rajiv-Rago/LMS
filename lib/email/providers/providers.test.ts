import { ConsoleEmailProvider } from "./console";
import { ResendEmailProvider } from "./resend";
import { logger } from "@/lib/logger";

const mockSend = jest.fn();
jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: mockSend } })),
}));

const message = { to: "person@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" };

describe("ResendEmailProvider", () => {
  it("reports a sent message", async () => {
    mockSend.mockResolvedValueOnce({ data: { id: "1" }, error: null });
    expect(await new ResendEmailProvider().send(message)).toEqual({ success: true });
  });

  it("reports a message Resend rejected", async () => {
    mockSend.mockResolvedValueOnce({ data: null, error: { message: "Domain not verified" } });
    expect(await new ResendEmailProvider().send(message)).toEqual({
      success: false,
      error: "Domain not verified",
    });
  });

  it("reports a network failure", async () => {
    mockSend.mockRejectedValueOnce(new Error("offline"));
    expect(await new ResendEmailProvider().send(message)).toEqual({
      success: false,
      error: "offline",
    });
  });
});

it("keeps the recipient out of the console provider's log", async () => {
  const info = jest.spyOn(logger, "info").mockImplementation(() => {});
  await new ConsoleEmailProvider().send(message);
  expect(JSON.stringify(info.mock.calls)).not.toContain(message.to);
  info.mockRestore();
});
