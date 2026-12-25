import { NextRequest } from "next/server";
import { POST } from "./route";
import { loadAssessment, saveAssessment } from "@/lib/ai/intake/store";
import { connectTestDb, clearTestDb, disconnectTestDb } from "@/__tests__/helpers/db";
import { env } from "@/lib/env";
import { MAX_COURSE_CONTEXT_LENGTH } from "@/lib/validation/coursePlanning";
import AIUsage from "@/lib/models/AIUsage";

const mockGenerate = jest.fn();
const learner = { userId: "507f1f77bcf86cd799439011", role: "user", subscriptionTier: "free", emailVerified: true };
const mockAuthenticate = jest.fn();
jest.mock("@/lib/auth", () => ({ authenticate: (...args: unknown[]) => mockAuthenticate(...args), requireCsrf: jest.fn().mockReturnValue(null), requireVerifiedEmail: jest.requireActual("@/lib/auth/middleware").requireVerifiedEmail }));
jest.mock("@/lib/ai/utils/providerResolver", () => ({ resolveProvider: jest.fn(() => ({ provider: "openai", apiKey: "test" })) }));
jest.mock("@/lib/ai", () => ({ createAIProvider: () => ({ generateText: mockGenerate }) }));
jest.mock("@/lib/logger", () => ({ captureException: jest.fn() }));
const decision = { sufficient: false, confidence: 0.6, knowledge_gaps: ["Functions"], strengths: [], next_question_focus: "Function parameters", starting_level: "beginner", prerequisite_coverage: ["Functions"], uncertainties: ["Parameter understanding"] };
const q = { question: "Which value is passed to a function?", options: ["A", "B", "C", "D"], correctIndex: 0, topic: "Functions" };
const respond = (data: unknown) => mockGenerate.mockResolvedValueOnce({ content: JSON.stringify(data) });
async function post(body: object) {
  const response = await POST(new NextRequest("http://localhost/api/courses/diagnostic", { method: "POST", body: JSON.stringify(body) }));
  return { status: response.status, ...(await response.json()) };
}
async function start(context?: string) {
  respond({ goals: ["Automate files", "Build APIs", "Analyze data"] });
  return post({ action: "start", topic: "Python", additionalContext: context });
}
async function knowledge() {
  const s = await start();
  respond(decision); respond({ questions: [q] });
  return post({ action: "goals", token: s.token, revision: s.revision, goalIndex: 0, experience: "intermediate" });
}
beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb);
beforeEach(() => { mockGenerate.mockReset(); mockAuthenticate.mockResolvedValue(learner); env.DIAGNOSTIC_MAX_ITERATIONS = 5; env.AI_RATE_LIMIT_ENABLED = true; });
afterEach(clearTestDb);

it("persists Unicode context server-side without exposing state or answer keys", async () => {
  const context = "学".repeat(MAX_COURSE_CONTEXT_LENGTH);
  const s = await start(context);
  expect(s.status).toBe(200);
  expect(s.token).toHaveLength(36);
  expect(s.round).toBe(0);
  expect(s.questionCount).toBe(0);
  expect((await loadAssessment(s.token, learner.userId))?.state.context).toBe(context);
  respond(decision); respond({ questions: [q] });
  const k = await post({ action: "goals", token: s.token, revision: s.revision, goalIndex: 0 });
  expect(k.questions[0]).not.toHaveProperty("correctIndex");
  expect(k).not.toHaveProperty("history");
});
it("requires knowledge questions even when the model trusts an experienced self-report", async () => {
  const s = await start();
  respond({ ...decision, sufficient: true, next_question_focus: "" });
  respond({ questions: [q] });
  const next = await post({ action: "goals", token: s.token, revision: s.revision, goalIndex: 0, experience: "advanced" });
  expect(next.phase).toBe("knowledge");
  expect(next.questions).toHaveLength(1);
  expect(mockGenerate.mock.calls.at(-1)[1].systemPrompt).toContain('"maxLength"');
});
it("resumes the exact pending round and rejects stale or duplicate answer submissions", async () => {
  const k = await knowledge();
  const resumed = await post({ action: "resume", token: k.token });
  expect(resumed).toEqual(k);
  respond({ ...decision, sufficient: true, strengths: ["Functions"] });
  respond({ questions: [{ ...q, question: "How do you handle a failed file operation?", topic: "Errors" }, { ...q, question: "What should a function return?", topic: "Return values" }] });
  const next = await post({ action: "evaluate", token: k.token, revision: k.revision, answers: [0], explanation: "I use scripts" });
  expect(next.phase).toBe("knowledge");
  const row = await loadAssessment(k.token, learner.userId);
  expect(row?.state.history[0]).toMatchObject({ answer: 0, explanation: "I use scripts" });
  expect((await post({ action: "evaluate", token: k.token, revision: k.revision, answers: [1] })).status).toBe(409);
  respond({ ...decision, sufficient: true, strengths: ["Functions"], knowledge_gaps: ["Errors"] });
  const done = await post({ action: "evaluate", token: next.token, revision: next.revision, answers: [1, 0] });
  expect(done.phase).toBe("summary");
  expect(done.profile.observedStrengths).toEqual(["Functions"]);
  expect(done.profile.observedGaps).toEqual(["Errors"]);
  expect((await post({ action: "resume", token: k.token })).profile).toEqual(done.profile);
});
it("does not allow another learner to read or skip an assessment", async () => {
  const k = await knowledge();
  mockAuthenticate.mockResolvedValue({ ...learner, userId: "507f1f77bcf86cd799439012" });
  expect((await post({ action: "resume", token: k.token })).status).toBe(404);
  expect((await post({ action: "skip", token: k.token, revision: k.revision })).status).toBe(404);
});
it("skips without a model and retains the chosen goal and evidence", async () => {
  const k = await knowledge();
  const calls = mockGenerate.mock.calls.length;
  const done = await post({ action: "skip", token: k.token, revision: k.revision });
  expect(done.completionReason).toBe("skipped");
  expect(done.profile.goals).toEqual(["Automate files"]);
  expect(mockGenerate).toHaveBeenCalledTimes(calls);
});
it("keeps partial answers on invalid LLM output", async () => {
  const k = await knowledge();
  respond({ sufficient: "yes" });
  const done = await post({ action: "evaluate", token: k.token, revision: k.revision, answers: [0] });
  expect(done.completionReason).toBe("error");
  expect(done.profile.observedStrengths).toEqual(["Functions"]);
  expect((await loadAssessment(k.token, learner.userId))?.state.history[0].answer).toBe(0);
});
it("rejects malformed answers and oversized context before calling the model", async () => {
  expect((await post({ action: "start", topic: "Python", additionalContext: "x".repeat(MAX_COURSE_CONTEXT_LENGTH + 1) })).status).toBe(400);
  expect(mockGenerate).not.toHaveBeenCalled();
  const k = await knowledge();
  expect((await post({ action: "evaluate", token: k.token, revision: k.revision, answers: [0, 1] })).status).toBe(400);
});
it("bounds provider timeout and forwards cancellation", async () => {
  const s = await start();
  mockGenerate.mockReturnValueOnce(new Promise(() => {}));
  const done = await post({ action: "goals", token: s.token, revision: s.revision, goalIndex: 0 });
  expect(done.completionReason).toBe("timeout");
  expect(mockGenerate.mock.calls.at(-1)[1].signal.aborted).toBe(true);
}, 30000);
it("atomically accepts only one concurrent state update", async () => {
  const s = await start();
  const record = (await loadAssessment(s.token, learner.userId))!;
  const results = await Promise.all([saveAssessment(record, record.state), saveAssessment(record, record.state)]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect((await loadAssessment(s.token, learner.userId))?.revision).toBe(1);
});

const used = async () => (await AIUsage.findOne({ user: learner.userId, category: "intake" }))?.count ?? 0;
const fill = (count: number) => AIUsage.updateOne(
  { user: learner.userId, category: "intake", dateKey: new Date().toISOString().slice(0, 10) },
  { $set: { count } }, { upsert: true },
);

it("requires a verified email", async () => {
  mockAuthenticate.mockResolvedValue({ ...learner, emailVerified: false });
  expect((await post({ action: "start", topic: "Python" })).status).toBe(403);
  expect(mockGenerate).not.toHaveBeenCalled();
  expect(await used()).toBe(0);
});
it("counts each request that may call a model, and no others", async () => {
  const k = await knowledge();
  expect(await used()).toBe(2);
  await post({ action: "resume", token: k.token });
  await post({ action: "evaluate", token: k.token, revision: k.revision + 1, answers: [0] });
  await post({ action: "skip", token: k.token, revision: k.revision });
  await post({ action: "evaluate", token: k.token, revision: k.revision + 1, answers: [0] });
  expect(await used()).toBe(2);
  respond({ goals: ["Automate files", "Build APIs", "Analyze data"] });
  const s = await post({ action: "start", topic: "Python" });
  await post({ action: "skip", token: s.token, revision: s.revision });
  expect(await used()).toBe(3);
});
it("returns 429 before calling the model and still allows resume and skip", async () => {
  const k = await knowledge();
  await fill(60);
  mockGenerate.mockClear();
  const response = await POST(new NextRequest("http://localhost/api/courses/diagnostic", { method: "POST", body: JSON.stringify({ action: "evaluate", token: k.token, revision: k.revision, answers: [0] }) }));
  expect(response.status).toBe(429);
  expect(response.headers.get("X-RateLimit-Limit")).toBe("60");
  expect(response.headers.get("X-RateLimit-Remaining")).toBe("0");
  expect(await response.json()).toMatchObject({ limit: 60, used: 60, remaining: 0, resetAt: expect.any(String) });
  expect((await post({ action: "start", topic: "Python" })).status).toBe(429);
  expect(mockGenerate).not.toHaveBeenCalled();
  expect((await post({ action: "resume", token: k.token })).revision).toBe(k.revision);
  expect((await post({ action: "skip", token: k.token, revision: k.revision })).phase).toBe("summary");
});
it("lets only one of several concurrent requests take the last use", async () => {
  await AIUsage.init();
  await fill(59);
  mockGenerate.mockResolvedValue({ content: JSON.stringify({ goals: ["A", "B", "C"] }) });
  const results = await Promise.all([1, 2, 3, 4].map(() => post({ action: "start", topic: "Python" })));
  expect(results.map(r => r.status).sort()).toEqual([200, 429, 429, 429]);
  expect(mockGenerate).toHaveBeenCalledTimes(1);
});
it("does not count when rate limiting is off", async () => {
  env.AI_RATE_LIMIT_ENABLED = false;
  await start();
  expect(await used()).toBe(0);
});
