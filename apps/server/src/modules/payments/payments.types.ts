import { z } from "zod";
import { paymentStatusEnum, paymentTypeEnum } from "../../db/schema/payments";
import { payoutStatusEnum } from "../../db/schema/landlord-payouts";
import { money, paginationFields } from "../../utils/validators";

// ─── Bodies ───────────────────────────────────────────────────────────────────

// POST /payments/down-payment. The amount comes from the offer, never the client
export const downPaymentSchema = z
  .object({
    offer_id: z.string().uuid("Invalid offer id"),
  })
  .strict();

// POST /payments/repayments/:scheduleId. Leave amount out to pay everything
// owed on the installment; send it to pay part (never more than is owed)
export const repaymentSchema = z
  .object({
    amount: money().optional(),
  })
  .strict();

// POST /payments/payouts (admin). The amount comes from the offer
export const payoutSchema = z
  .object({
    application_id: z.string().uuid("Invalid application id"),
  })
  .strict();

// ─── Queries ──────────────────────────────────────────────────────────────────

export const listPaymentsQuerySchema = z.object({
  ...paginationFields,
  payment_type: z.enum(paymentTypeEnum.enumValues).optional(),
  payment_status: z.enum(paymentStatusEnum.enumValues).optional(),
  application_id: z.string().uuid().optional(),
});

export const listPayoutsQuerySchema = z.object({
  ...paginationFields,
  payout_status: z.enum(payoutStatusEnum.enumValues).optional(),
  application_id: z.string().uuid().optional(),
});

export const listSchedulesQuerySchema = z.object({
  offer_id: z.string().uuid().optional(),
});

// ─── Params ───────────────────────────────────────────────────────────────────

export const paymentIdParamSchema = z.object({ id: z.string().uuid("Invalid payment id") });
export const payoutIdParamSchema = z.object({ id: z.string().uuid("Invalid payout id") });
export const scheduleIdParamSchema = z.object({ scheduleId: z.string().uuid("Invalid installment id") });

// Our references only ever contain these characters
export const referenceParamSchema = z.object({
  reference: z.string().min(1).max(255).regex(/^[A-Za-z0-9_-]+$/, "Invalid reference"),
});

// ─── Inferred types ───────────────────────────────────────────────────────────

export type DownPaymentInput = z.infer<typeof downPaymentSchema>;
export type RepaymentInput = z.infer<typeof repaymentSchema>;
export type PayoutInput = z.infer<typeof payoutSchema>;
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;
export type ListPayoutsQuery = z.infer<typeof listPayoutsQuerySchema>;
export type ListSchedulesQuery = z.infer<typeof listSchedulesQuerySchema>;
export type PaymentIdParams = z.infer<typeof paymentIdParamSchema>;
export type PayoutIdParams = z.infer<typeof payoutIdParamSchema>;
export type ScheduleIdParams = z.infer<typeof scheduleIdParamSchema>;
export type ReferenceParams = z.infer<typeof referenceParamSchema>;
