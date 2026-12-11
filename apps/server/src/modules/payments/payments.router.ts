import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import {
  downPaymentSchema,
  listPaymentsQuerySchema,
  listPayoutsQuerySchema,
  listSchedulesQuerySchema,
  paymentIdParamSchema,
  payoutIdParamSchema,
  payoutSchema,
  referenceParamSchema,
  repaymentSchema,
  scheduleIdParamSchema,
} from "./payments.types";
import {
  createPayout,
  getPaymentById,
  listPayments,
  listPayouts,
  listSchedules,
  startDownPayment,
  startRepayment,
  verifyPayment,
  verifyPayout,
} from "./payments.controller";

// Mounted at /api/v1/payments
// The Paystack webhook is NOT here: it's registered in app.ts before
// express.json(), because its signature needs the raw request body
export const paymentRouter = Router();

const tenant = authorize("tenant");
const admin = authorize("admin");

// ── Tenants pay ─────────────────────────────────────────────────────────────
paymentRouter.post("/down-payment", authenticate, tenant, validate(downPaymentSchema), startDownPayment);
paymentRouter.post(
  "/repayments/:scheduleId",
  authenticate,
  tenant,
  validate(scheduleIdParamSchema, "params"),
  validate(repaymentSchema),
  startRepayment,
);
paymentRouter.get(
  "/verify/:reference",
  authenticate,
  authorize("tenant", "admin"),
  validate(referenceParamSchema, "params"),
  verifyPayment,
);

// ── Schedules and payouts (registered before /:id so they aren't read as ids) ──
paymentRouter.get(
  "/schedules",
  authenticate,
  authorize("tenant", "admin"),
  validate(listSchedulesQuerySchema, "query"),
  listSchedules,
);
paymentRouter.get(
  "/payouts",
  authenticate,
  authorize("landlord", "admin"),
  validate(listPayoutsQuerySchema, "query"),
  listPayouts,
);
paymentRouter.post("/payouts", authenticate, admin, validate(payoutSchema), createPayout);
paymentRouter.post(
  "/payouts/:id/verify",
  authenticate,
  admin,
  validate(payoutIdParamSchema, "params"),
  verifyPayout,
);

// ── Reading payments ────────────────────────────────────────────────────────
paymentRouter.get(
  "/",
  authenticate,
  authorize("tenant", "admin"),
  validate(listPaymentsQuerySchema, "query"),
  listPayments,
);
paymentRouter.get(
  "/:id",
  authenticate,
  authorize("tenant", "admin"),
  validate(paymentIdParamSchema, "params"),
  getPaymentById,
);
