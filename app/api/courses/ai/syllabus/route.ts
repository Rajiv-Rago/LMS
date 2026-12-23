import { courseTopicSchema, courseContextSchema } from "@/lib/validation/coursePlanning";
import { learnerProfileSchema } from "@/lib/ai/intake/profile";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticate, requireCsrf } from "@/lib/auth";
import { AIProviderName, AITier } from "@/lib/ai/types";
import { resolveProvider } from "@/lib/ai/utils/providerResolver";
import { getUserAIPreferences } from "@/lib/ai/utils/userPreferences";
import { aiTierSchema, aiProviderSchema } from "@/lib/validation/aiSchemas";
import { enqueueChargedJob } from "@/lib/queue/enqueueCharged";
import { enforceAIRateLimit, addRateLimitHeaders } from "@/lib/ai/rateLimit";
import { captureException } from "@/lib/logger";
import { getCorrelationId, CORRELATION_HEADER } from "@/lib/telemetry/correlationId";
import { ErrorCodes } from "@/lib/telemetry/errorCodes";

const createSyllabusSchema = z
  .object({
    topic: courseTopicSchema,
    targetLevel: z.enum(["beginner", "intermediate", "advanced"]).optional(),
    complexity: z.enum(["foundations", "standard", "deep", "beginner", "intermediate", "advanced"]).optional(),
    estimatedDuration: z.string().min(1).max(100),
    additionalContext: courseContextSchema.optional(),
    includeVideos: z.boolean().optional(),
    passingScore: z.number().min(0).max(100).optional(),
    learnerProfile: learnerProfileSchema.optional(),
    knowledgeProfile: z.string().max(5000).optional(),
    tier: aiTierSchema.optional(),
    provider: aiProviderSchema.optional(),
    model: z.string().max(256).optional(),
  })
  .refine((data) => !(data.tier && data.provider), {
    message: "Cannot specify both tier and provider",
    path: ["tier"],
  });

export async function POST(request: NextRequest) {
  const correlationId = getCorrelationId(request);

  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const validation = createSyllabusSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    const { topic, targetLevel, complexity, estimatedDuration, additionalContext, includeVideos, passingScore, knowledgeProfile, learnerProfile, tier, provider, model } =
      validation.data;
    const { complexityToLevel } = await import("@/lib/ai/utils/promptUtils");
    const effectiveLevel = learnerProfile?.startingLevel ?? complexityToLevel(
      (complexity ?? targetLevel ?? "standard") as "foundations" | "standard" | "deep"
    );

    // Fail fast: verify provider is configured before enqueueing
    const userPreferences = (tier || provider) ? undefined : await getUserAIPreferences(user.userId);

    const resolved = resolveProvider({
      requestProvider: provider as AIProviderName,
      requestModel: model,
      requestTier: tier as AITier,
      userPreferences,
    });

    if (!resolved) {
      const requestedProvider = provider || process.env.AI_PROVIDER || "openai";
      captureException(new Error(`Provider not configured: ${requestedProvider}`), {
        operation: "resolve-provider",
        correlationId,
      });
      return NextResponse.json(
        {
          error: "AI service is temporarily unavailable. Please try again later.",
          code: ErrorCodes.PROVIDER_RESOLUTION_FAILED,
          correlationId,
        },
        { status: 503 }
      );
    }

    // Charge last, once the request is known to be valid
    const subTier = user.role === "admin" ? "admin" as const : user.subscriptionTier;
    const rateCheck = await enforceAIRateLimit(user.userId, subTier, "credits");
    if (rateCheck.blocked) return rateCheck.response;

    const jobId = await enqueueChargedJob({
      type: "ai.generate-syllabus",
      data: { topic, targetLevel: effectiveLevel, complexity: complexity ?? targetLevel ?? "standard", estimatedDuration, additionalContext, includeVideos, passingScore, knowledgeProfile, learnerProfile, tier, provider, model },
      userId: user.userId,
    }, subTier, rateCheck.result);

    const jsonResponse = NextResponse.json({ jobId }, { status: 202 });
    jsonResponse.headers.set(CORRELATION_HEADER, correlationId);
    addRateLimitHeaders(jsonResponse, rateCheck.result);
    return jsonResponse;
  } catch (error) {
    captureException(error, { operation: "Create syllabus error", correlationId });
    return NextResponse.json(
      { error: "Something went wrong. Please try again later.", correlationId },
      { status: 500 }
    );
  }
}
