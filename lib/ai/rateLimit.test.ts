import mongoose from "mongoose";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../__tests__/helpers/db";
import AIUsage, { AIUsageCategory } from "@/lib/models/AIUsage";
import { checkAIRateLimit } from "./rateLimit";

beforeAll(async () => {
  await connectTestDb();
  await AIUsage.init();
}, 30000);
afterEach(clearTestDb);
afterAll(disconnectTestDb, 30000);

it.each([
  ["questions", "free", 50],
  ["questions", "plus", 200],
  ["intake", "free", 60],
  ["intake", "plus", 300],
] as const)("allows %s for %s up to %i a day", async (category: AIUsageCategory, tier, limit) => {
  const user = new mongoose.Types.ObjectId().toString();
  const dateKey = new Date().toISOString().slice(0, 10);
  await AIUsage.create({ user, category, dateKey, count: limit - 2 });

  const results = await Promise.all(Array.from({ length: 6 }, () => checkAIRateLimit(user, tier, category)));

  expect(results.filter((r) => r.allowed)).toHaveLength(2);
  expect(results[0].limit).toBe(limit);
  expect((await AIUsage.findOne({ user, category }))?.count).toBe(limit);
});

it.each(["questions", "intake", "credits"] as const)("does not limit or count %s for admins", async (category) => {
  const result = await checkAIRateLimit(new mongoose.Types.ObjectId().toString(), "admin", category);
  expect(result).toMatchObject({ allowed: true, limit: Infinity });
  expect(await AIUsage.countDocuments()).toBe(0);
});
