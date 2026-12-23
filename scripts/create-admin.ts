import "dotenv/config";
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { z } from "zod";
import User from "../lib/models/User";

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email || !z.email().safeParse(email).success) {
    console.error("Usage: npm run create-admin -- <email>");
    process.exit(1);
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("MONGODB_URI is not set");
    process.exit(1);
  }

  await mongoose.connect(uri);
  try {
    // The unique email index must exist before relying on it
    await User.init();

    // Deleted accounts still hold their email
    const existing = await User.findOne({ email }, "_id", {
      includeSoftDeleted: true,
    });
    if (existing) {
      console.error("An account with that email already exists.");
      process.exitCode = 1;
      return;
    }

    const password = randomBytes(24).toString("base64url");
    await User.create({
      email,
      name: "Administrator",
      password,
      role: "admin",
      subscriptionTier: "admin",
      emailVerifiedAt: new Date(),
    });
    console.log(`Admin created. Password (shown once): ${password}`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(
    "Admin creation failed:",
    error instanceof Error ? error.message : error
  );
  process.exit(1);
});
