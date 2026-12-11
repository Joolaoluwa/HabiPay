import { Router } from "express";
import { validate } from "../../middleware/validate";
import {
  loginSchema,
  signupSchema,
  verifyOtpSchema,
  resendOtpSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
} from "./auth.types";
import {
  login,
  signup,
  verifyOtpHandler,
  resendOtpHandler,
  forgotPasswordHandler,
  resetPasswordHandler,
  refresh,
  logout,
} from "./auth.controller";
import {
  loginLimiter,
  passwordResetLimiter,
  otpSendLimiter,
  otpVerifyLimiter,
  registerLimiter,
} from "../../middleware/rateLimiter";

export const authRouter = Router();

authRouter.post("/signup", validate(signupSchema), registerLimiter, signup);
authRouter.post(
  "/verify-otp",
  otpVerifyLimiter,
  validate(verifyOtpSchema),
  verifyOtpHandler,
);
authRouter.post(
  "/resend-otp",
  otpSendLimiter,
  validate(resendOtpSchema),
  resendOtpHandler,
);
authRouter.post(
  "/forgot-password",
  passwordResetLimiter,
  validate(forgotPasswordSchema),
  forgotPasswordHandler,
);
authRouter.post(
  "/reset-password",
  passwordResetLimiter,
  validate(resetPasswordSchema),
  resetPasswordHandler,
);
authRouter.post("/login", loginLimiter, validate(loginSchema), login);
authRouter.post("/refresh", refresh);
authRouter.post("/logout", logout);
