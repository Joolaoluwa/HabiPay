import { z } from "zod";
import {
  applicationPaymentPlanEnum,
  applicationStatusEnum,
} from "../../db/schema/applications";
import { money, paginationFields } from "../../utils/validators";

// ─── Body schemas ─────────────────────────────────────────────────────────────

// The tenant chooses only the property and how much to pay upfront.
// Every other amount is calculated on the server from the property and
// financing.ts, so a client can never send its own rent or financing figure

const paymentPlan = z.enum(applicationPaymentPlanEnum.enumValues);

export const createApplicationSchema = z
  .object({
    property_id: z.string().uuid("Invalid property id"),
    down_payment: money(),
    payment_plan: paymentPlan.optional().default("financed"),
  })
  .strict();

// Only the down payment can change, and only while the application is a draft.
// To apply for a different property, cancel and start a new application
export const updateApplicationSchema = z
  .object({
    down_payment: money(),
  })
  .strict();

// ─── Query and params ─────────────────────────────────────────────────────────

export const listApplicationsQuerySchema = z.object({
  ...paginationFields,
  status: z.enum(applicationStatusEnum.enumValues).optional(),
  property_id: z.string().uuid().optional(),
  // Admins only. Ignored for everyone else
  tenant_id: z.string().uuid().optional(),
});

export const applicationIdParamSchema = z.object({
  id: z.string().uuid("Invalid application id"),
});

// ─── Inferred types ───────────────────────────────────────────────────────────

export type CreateApplicationInput = z.infer<typeof createApplicationSchema>;
export type UpdateApplicationInput = z.infer<typeof updateApplicationSchema>;
export type ListApplicationsQuery = z.infer<typeof listApplicationsQuerySchema>;
export type ApplicationIdParams = z.infer<typeof applicationIdParamSchema>;
