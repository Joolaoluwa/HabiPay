import { z } from "zod";
import { adminActionTypeEnum, adminTargetTypeEnum } from "../../db/schema/admin-actions";
import { paginationFields } from "../../utils/validators";

const isoDate = z.string().date("Use the format YYYY-MM-DD");

// ─── Bodies ───────────────────────────────────────────────────────────────────

// POST /admin/applications/:id/flag — marks an application for attention
export const flagApplicationSchema = z
  .object({
    reason: z.string().trim().min(3).max(1000),
  })
  .strict();

// PATCH /admin/users/:id/status
export const userStatusSchema = z
  .object({
    status: z.enum(["active", "suspended"]),
    reason: z.string().trim().min(3).max(1000),
  })
  .strict();

// ─── Queries ──────────────────────────────────────────────────────────────────

export const queueQuerySchema = z.object({ ...paginationFields });

export const listActionsQuerySchema = z
  .object({
    ...paginationFields,
    target_type: z.enum(adminTargetTypeEnum.enumValues).optional(),
    target_id: z.string().uuid().optional(),
    action_type: z.enum(adminActionTypeEnum.enumValues).optional(),
    admin_user_id: z.string().uuid().optional(),
    application_id: z.string().uuid().optional(),
    from: isoDate.optional(), // inclusive
    to: isoDate.optional(),   // inclusive
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: "from must be on or before to", path: ["from"] });

// ─── Params ───────────────────────────────────────────────────────────────────

export const adminIdParamSchema = z.object({ id: z.string().uuid("Invalid id") });

// ─── Inferred types ───────────────────────────────────────────────────────────

export type FlagApplicationInput = z.infer<typeof flagApplicationSchema>;
export type UserStatusInput = z.infer<typeof userStatusSchema>;
export type QueueQuery = z.infer<typeof queueQuerySchema>;
export type ListActionsQuery = z.infer<typeof listActionsQuerySchema>;
export type AdminIdParams = z.infer<typeof adminIdParamSchema>;
