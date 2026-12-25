import bcrypt from "bcryptjs";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import { buildRequest } from "../../helpers/api";
import { createTestUser } from "../../helpers/fixtures";
import { POST as resetPassword } from "@/app/api/auth/reset-password/route";
import { GET as listSessions } from "@/app/api/auth/sessions/route";
import { authorizeCredentials } from "@/lib/auth/credentials";
import { validateAuthSession } from "@/lib/auth/sessionRegistry";
import AuthSession from "@/lib/models/AuthSession";
import User from "@/lib/models/User";

beforeAll(async () => {
  await connectTestDb();
}, 30000);
afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});
afterAll(async () => {
  await disconnectTestDb();
}, 30000);

async function setup() {
  const { user, token } = await createTestUser({ password: "password123" });
  await User.updateOne(
    { _id: user._id },
    { $set: { resetPasswordToken: await bcrypt.hash("reset-token", 4), resetPasswordExpires: new Date(Date.now() + 60_000) } }
  );
  const reset = () =>
    resetPassword(
      buildRequest("POST", "/api/auth/reset-password", {
        body: { token: "reset-token", email: user.email, password: "New-password456!" },
      })
    );
  const signIn = (password: string) =>
    authorizeCredentials({ email: user.email, password }, buildRequest("POST", "/api/auth/callback/credentials"));
  const status = async () => (await listSessions(buildRequest("GET", "/api/auth/sessions", { token }))).status;
  return { user, reset, signIn, status };
}

const passwordIs = async (id: unknown, password: string) =>
  (await User.findById(id).select("+password"))!.comparePassword(password);

describe("password reset and sessions", () => {
  it("signs the account out everywhere and leaves other accounts signed in", async () => {
    const { user, reset, signIn, status } = await setup();
    const second = await signIn("password123");
    const other = await createTestUser();
    expect(await status()).toBe(200);

    expect((await reset()).status).toBe(200);

    expect(await status()).toBe(401);
    expect(await validateAuthSession(second!.sessionId, second!.id)).toBe(false);
    expect(await AuthSession.countDocuments({ userId: user._id })).toBe(0);
    expect(await AuthSession.countDocuments({ userId: other.user._id })).toBe(1);

    const fresh = await signIn("New-password456!");
    expect(await validateAuthSession(fresh!.sessionId, fresh!.id)).toBe(true);
  });

  it("refuses old sessions even when they cannot be removed from the registry", async () => {
    const { user, reset, status } = await setup();
    jest.spyOn(AuthSession, "deleteMany").mockRejectedValueOnce(new Error("unavailable"));

    expect((await reset()).status).toBe(200);

    expect(await AuthSession.countDocuments({ userId: user._id })).toBe(1);
    expect(await status()).toBe(401);
    expect(await passwordIs(user._id, "New-password456!")).toBe(true);
  });

  it("refuses a sign-in that was checking the old password while the reset ran", async () => {
    const { reset, signIn } = await setup();
    const compare = User.prototype.comparePassword;
    jest.spyOn(User.prototype, "comparePassword").mockImplementationOnce(async function (this: unknown, password: string) {
      const matches = await compare.call(this, password);
      await reset();
      return matches;
    });

    const overlapping = await signIn("password123");

    expect(overlapping).not.toBeNull();
    expect(await validateAuthSession(overlapping!.sessionId, overlapping!.id)).toBe(false);
  });

  it("keeps the old password when the new one cannot be saved", async () => {
    const { user, reset, status } = await setup();
    jest.spyOn(User.prototype, "save").mockRejectedValueOnce(new Error("write failed"));

    expect((await reset()).status).toBe(500);

    expect(await passwordIs(user._id, "password123")).toBe(true);
    expect(await status()).toBe(200);
  });
});
