import { z } from "zod";
import { offerStatusEnum } from "../../db/schema/financing-offers";
import { money, paginationFields } from "../../utils/validators";

// ─── Admin decision on an application ─────────────────────────────────────────

// POST /applications/:id/approve
// down_payment: optional. An admin may require MORE upfront than the tenant
// offered (e.g. to bring a medium-risk ratio down); never less
// notes: required when approving against a "decline" recommendation (checked in the controller)
export const approveApplicationSchema = z
  .object({
    down_payment: money().optional(),
    notes: z.string().trim().min(3).max(1000).optional(),
  })
  .strict();

// POST /applications/:id/decline — the tenant is shown this reason
export const declineApplicationSchema = z
  .object({
    reason: z.string().trim().min(3).max(1000),
  })
  .strict();

// ─── Offers ───────────────────────────────────────────────────────────────────

export const listOffersQuerySchema = z.object({
  ...paginationFields,
  status: z.enum(offerStatusEnum.enumValues).optional(),
  application_id: z.string().uuid().optional(),
});

export const offerIdParamSchema = z.object({
  id: z.string().uuid("Invalid offer id"),
});

// The decision routes live under /applications/:id
export const decisionParamSchema = z.object({
  id: z.string().uuid("Invalid application id"),
});

// ─── Inferred types ───────────────────────────────────────────────────────────

export type ApproveApplicationInput = z.infer<typeof approveApplicationSchema>;
export type DeclineApplicationInput = z.infer<typeof declineApplicationSchema>;
export type ListOffersQuery = z.infer<typeof listOffersQuerySchema>;
export type OfferIdParams = z.infer<typeof offerIdParamSchema>;
export type DecisionParams = z.infer<typeof decisionParamSchema>;
