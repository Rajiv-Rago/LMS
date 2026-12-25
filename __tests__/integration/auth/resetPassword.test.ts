import bcrypt from "bcryptjs";
import { cookies } from "next/headers";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import { buildRequest } from "../../helpers/api";
import { createTestUser } from "../../helpers/fixtures";
import { POST as resetPassword } from "@/app/api/auth/reset-password/route";
import { GET as listSessions } from "@/app/api/auth/sessions/route";
import { authorizeCredentials } from "@/lib/auth/credentials";
import { validateAuthSession } from "@/lib/auth/sessionRegistry";
import AuthSession from "@/lib/models/AuthSession";
import User from "@/lib/models/User";
import OAuthAccount from "@/lib/models/OAuthAccount";
import { authCallbacks } from "@/lib/auth/authjsCallbacks";
import { POST as createLinkIntent } from "@/app/api/auth/providers/link-intent/route";
import { resolveOAuthSignIn } from "@/lib/auth/oauth";

jest.mock("next/headers", () => ({ cookies: jest.fn() }));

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
  const reset = (password = "New-password456!") =>
    resetPassword(
      buildRequest("POST", "/api/auth/reset-password", {
        body: { token: "reset-token", email: user.email, password },
      })
    );
  const signIn = (password: string) =>
    authorizeCredentials({ email: user.email, password }, buildRequest("POST", "/api/auth/callback/credentials"));
  const status = async () => (await listSessions(buildRequest("GET", "/api/auth/sessions", { token }))).status;
  return { user, token, reset, signIn, status };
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

it("accepts a reset link once when it is used twice at the same moment", async () => {
  const { user, reset } = await setup();
  const passwords = ["First-password1!", "Second-password2!"];

  const responses = await Promise.all(passwords.map((password) => reset(password)));
  const statuses = responses.map((response) => response.status);

  expect([...statuses].sort()).toEqual([200, 400]);
  expect(await responses[statuses.indexOf(400)].json()).toEqual({ error: "Invalid or expired reset token" });
  expect(await passwordIs(user._id, passwords[statuses.indexOf(200)])).toBe(true);
  expect((await User.findById(user._id))!.sessionVersion).toBe(1);
});

it("keeps a raised session version when an older loaded account is saved", async () => {
  const { user, reset } = await setup();
  await User.collection.updateOne({ _id: user._id }, { $unset: { sessionVersion: "" } });
  const older = (await User.findById(user._id))!;
  await reset();

  older.name = "Renamed";
  await older.save();

  expect((await User.findById(user._id))!.sessionVersion).toBe(1);
});

describe("provider links and password reset", () => {
  const account = { provider: "google", providerAccountId: "google-link", type: "oauth" as const };
  const profile = { email: "provider@example.com", email_verified: true };

  async function startLink(token: string) {
    const response = await createLinkIntent(
      buildRequest("POST", "/api/auth/providers/link-intent", { token, body: { provider: "google" } })
    );
    const value = response.cookies.get("oauth_link_intent")!.value;
    jest.mocked(cookies).mockResolvedValue({
      get: () => ({ value }),
      delete: jest.fn(),
    } as unknown as Awaited<ReturnType<typeof cookies>>);
  }
  const completeLink = () =>
    authCallbacks.jwt!({ token: {}, user: undefined as never, account, profile, trigger: "signIn" });

  it("completes a link started by a current sign-in, also after an earlier reset", async () => {
    const { user, reset, signIn } = await setup();
    await reset();
    const session = await signIn("New-password456!");
    const { encodeAuthJsSessionToken } = await import("../../helpers/authjsToken");
    await startLink(await encodeAuthJsSessionToken({ ...session! }));

    const linked = await completeLink();

    expect(await OAuthAccount.countDocuments({ userId: user._id })).toBe(1);
    expect(await validateAuthSession(linked!.sessionId as string, user._id.toString())).toBe(true);
  });

  it("refuses a provider link started before the reset", async () => {
    const { user, token, reset } = await setup();
    await startLink(token);
    await reset();

    await expect(completeLink()).rejects.toThrow();

    expect(await OAuthAccount.countDocuments()).toBe(0);
    expect(await AuthSession.countDocuments({ userId: user._id })).toBe(0);
  });

  it("removes the link when the reset lands while linking", async () => {
    const { user, token, reset } = await setup();
    await startLink(token);
    const create = OAuthAccount.create.bind(OAuthAccount);
    jest.spyOn(OAuthAccount, "create").mockImplementationOnce((async (doc: Parameters<typeof create>[0]) => {
      await reset();
      return create(doc);
    }) as never);

    await expect(completeLink()).rejects.toThrow();

    expect(await OAuthAccount.countDocuments()).toBe(0);
    expect(await AuthSession.countDocuments({ userId: user._id })).toBe(0);
  });

  it("creates an accepted session for a provider sign-in after a reset", async () => {
    const { user, reset } = await setup();
    await OAuthAccount.create({
      ...account, userId: user._id, email: user.email, emailVerified: true,
      linkedAt: new Date(), lastLoginAt: new Date(),
    });
    await reset();

    const result = await resolveOAuthSignIn({ account, profile });

    expect(await validateAuthSession(result!.sessionId, result!.id)).toBe(true);
  });
});
