import rateLimit, { Options } from "express-rate-limit";
import { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/appresponse";
import { TokenPayload } from "../modules/auth/auth.service";

const isProd = process.env.NODE_ENV === "production";

// Passes a 429 to the error handler, so it gets the same JSON shape as every other error
const tooMany =
  (message: string) => (_req: Request, _res: Response, next: NextFunction) =>
    next(new AppError(429, message));

// Shared settings. `skip` turns limits off in automated tests, so the test
// agent can fire hundreds of requests without being blocked
const base = (
  windowMs: number,
  limit: number,
  message: string,
): Partial<Options> => ({
  windowMs,
  limit,
  standardHeaders: "draft-7", // tells the client how many requests are left and when it resets
  legacyHeaders: false,
  handler: tooMany(message),
  skip: () => process.env.NODE_ENV === "test",
});

// ─── By IP: for routes used before the user is signed in ──────────────────────

// Whole API: generous
export const apiLimiter = rateLimit(
  base(15 * 60 * 1000, 300, "Too many requests, please try again later"),
);

// One instance per route, so each has its own counter: a user registering,
// verifying and logging in uses three separate allowances, not one shared one
const authRoute = (limit: number, message: string) =>
  rateLimit({
    ...base(15 * 60 * 1000, isProd ? limit : limit * 2, message),
    skipSuccessfulRequests: true,
  });

export const loginLimiter = authRoute(
  5,
  "Too many login attempts, please try again in 15 minutes",
);
export const registerLimiter = authRoute(
  5,
  "Too many sign-up attempts, please try again in 15 minutes",
);
export const otpSendLimiter = authRoute(
  3,
  "Too many codes requested, please try again in 15 minutes",
);
export const otpVerifyLimiter = authRoute(
  5,
  "Too many code attempts, please try again in 15 minutes",
);
export const passwordResetLimiter = authRoute(
  3,
  "Too many reset requests, please try again in 15 minutes",
);

// ─── By user: for routes after authenticate ───────────────────────────────────

// Counts by the signed-in user's id. MUST come after authenticate in the
// route, because that's what sets req.user
export const perUser = (windowMs: number, limit: number, message: string) =>
  rateLimit({
    ...base(windowMs, limit, message),
    keyGenerator: (req: Request) => (req.user as TokenPayload).id,
  });

export const bankVerificationLimiter = perUser(
  60 * 60 * 1000,
  5,
  "Too many bank verification attempts, please try again in 1 hour",
);
export const documentUploadLimiter = perUser(
  60 * 60 * 1000,
  10,
  "Too many document uploads, please try again in 1 hour",
);
export const propertyImageLimiter = perUser(
  60 * 60 * 1000,
  20,
  "Too many image uploads, please try again in 1 hour",
);
