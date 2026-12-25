import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/db";
import User from "@/lib/models/User";
import AuthSession from "@/lib/models/AuthSession";
import { requireCsrf } from "@/lib/auth";
import { resetPasswordSchema } from "@/lib/validation/authSchemas";
import { logAuditEvent } from "@/lib/auth/auditLog";
import { captureException } from "@/lib/logger";

export async function POST(request: NextRequest) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const body = await request.json();
    const validation = resetPasswordSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    const { token, email, password } = validation.data;

    await dbConnect();

    // Find user by email with unexpired reset token
    const user = await User.findOne({
      email,
      resetPasswordExpires: { $gt: new Date() },
    }).select("+resetPasswordToken +resetPasswordExpires");

    if (!user || !user.resetPasswordToken) {
      return NextResponse.json(
        { error: "Invalid or expired reset token" },
        { status: 400 }
      );
    }

    // Verify token against stored hash
    const isValidToken = await bcrypt.compare(token, user.resetPasswordToken);
    if (!isValidToken) {
      return NextResponse.json(
        { error: "Invalid or expired reset token" },
        { status: 400 }
      );
    }

    // Update password and clear reset fields
    const storedToken = user.resetPasswordToken;
    user.password = password;
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    user.failedLoginAttempts = 0;
    user.lockUntil = undefined;
    // Saved in the same write as the password, so it ends every session at once
    user.$inc("sessionVersion", 1);
    // A token works once: save only while it is still the stored one
    user.$where = { resetPasswordToken: storedToken };
    try {
      await user.save();
    } catch (error) {
      if (!(error instanceof mongoose.Error.DocumentNotFoundError)) throw error;
      return NextResponse.json(
        { error: "Invalid or expired reset token" },
        { status: 400 }
      );
    }

    // The sessions are already refused; this only removes them from the registry
    try {
      await AuthSession.deleteMany({ userId: user._id });
    } catch (error) {
      captureException(error, { operation: "Reset password session cleanup" });
    }

    await logAuditEvent(request, {
      userId: user._id.toString(),
      action: "password.reset.complete",
      resource: "user",
      resourceId: user._id.toString(),
    });

    return NextResponse.json({
      message: "Password has been reset successfully. You can now log in.",
    });
  } catch (error) {
    captureException(error, { operation: "Reset password error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
