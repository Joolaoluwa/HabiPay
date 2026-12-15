import { db } from "../../config/db";
import { admin_actions, AdminActionType, AdminTargetType } from "../../db/schema/admin-actions";
import type { Tx } from "../properties/properties.service";

type Executor = typeof db | Tx;

export type AdminActionEntry = {
  adminUserId: string;
  actionType: AdminActionType;
  targetType: AdminTargetType;
  targetId: string;
  applicationId?: string | null; // set when the action relates to an application
  reason?: string | null;
  details?: Record<string, unknown> | null;
};

// Records an admin action. Pass the transaction (tx) when the action changes
// data, so the change and its log entry are saved together or not at all:
//
//   await db.transaction(async (tx) => {
//     await tx.update(...);
//     await logAdminAction(tx, { adminUserId, actionType: "approve", ... });
//   });
//
// For actions with no transaction, pass db
export async function logAdminAction(executor: Executor, entry: AdminActionEntry) {
  const [row] = await executor
    .insert(admin_actions)
    .values({
      admin_user_id: entry.adminUserId,
      action_type: entry.actionType,
      target_type: entry.targetType,
      target_id: entry.targetId,
      application_id: entry.applicationId ?? null,
      reason: entry.reason ?? null,
      details: entry.details ?? null,
    })
    .returning();
  return row;
}

// Records [before, after] for each field that changed, for the details column.
// Fields that didn't change are left out, so the log shows only what moved
export function changes<T extends Record<string, unknown>>(before: T, after: Partial<T>) {
  const diff: Record<string, [unknown, unknown]> = {};
  for (const [key, value] of Object.entries(after)) {
    if (value !== undefined && value !== before[key]) diff[key] = [before[key], value];
  }
  return diff;
}
