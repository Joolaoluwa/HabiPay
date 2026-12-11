import { z } from "zod";

// Routes live under /applications/:id/risk, so the id comes from the parent path
export const riskApplicationParamSchema = z.object({
  id: z.string().uuid("Invalid application id"),
});

// POST /applications/:id/risk/evaluate — the body is optional
export const evaluateRiskSchema = z
  .object({
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

// PATCH /applications/:id/risk/funds-check — the admin's reading of the bank
// statements: does the balance cover the down payment?
export const fundsCheckSchema = z
  .object({
    confirmed: z.boolean(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

export type RiskApplicationParams = z.infer<typeof riskApplicationParamSchema>;
export type EvaluateRiskInput = z.infer<typeof evaluateRiskSchema>;
export type FundsCheckInput = z.infer<typeof fundsCheckSchema>;
