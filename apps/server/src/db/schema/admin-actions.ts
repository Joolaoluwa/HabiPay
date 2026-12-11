import {
  pgTable,
  pgEnum,
  uuid,
  text,
  jsonb,
  timestamp,
  index,
} from "drizzle-orm/pg-core";
import { users } from "./users";
import { applications } from "./applications";

// ─── Enums ────────────────────────────────────────────────────────────────────

// New values are appended, never inserted in the middle
export const adminActionTypeEnum = pgEnum("admin_action_type", [
  "approve",
  "decline",
  "flag",
  "edit",
  "verify", // tenant verification checks set
  "review_document", // a document verified or rejected
  "funds_check", // bank balance checked against the upfront payment
  "re_evaluate", // risk evaluation run again
  "upload_agreement", // landlord's tenancy agreement uploaded
  "payout", // landlord payout triggered or verified
  "update_referral", // a referral moved along
  "suspend",
  "reactivate",
]);

// What the action was taken on. target_id points at a row in that table
export const adminTargetTypeEnum = pgEnum("admin_target_type", [
  "application",
  "tenant_profile",
  "document",
  "payout",
  "referral",
  "user",
  "property",
]);

// ─── Table ────────────────────────────────────────────────────────────────────

// Append-only compliance log of everything an admin does. Written by
// logAdminAction(), inside the same transaction as the change it records,
// so a change can never exist without its log entry
export const admin_actions = pgTable(
  "admin_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    // Relationship — many actions are taken by one admin user
    // Must be a user with the admin role
    // Enforced at application logic level, not DB level
    // RESTRICT: this is a compliance record, so the admin cannot be deleted
    // while their actions exist; deactivate via users.status instead
    admin_user_id: uuid("admin_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),

    // What was acted on. Not a foreign key: it can point at any of the tables
    // in admin_target_type. The rows it points at are never hard-deleted
    target_type: adminTargetTypeEnum("target_type").notNull(),
    target_id: uuid("target_id").notNull(),

    // Set whenever the action relates to an application (directly, or through
    // its documents or payout), so an application's whole history is one query
    // Nullable: suspending a user or verifying a tenant has no application
    // RESTRICT: an application cannot be deleted while its decision history exists
    application_id: uuid("application_id").references(() => applications.id, {
      onDelete: "restrict",
    }),

    // What the admin did
    action_type: adminActionTypeEnum("action_type").notNull(),

    // Why they did it
    // Nullable: an approval may need no explanation
    // Required for decline, flag, edit, suspend and reject decisions
    // Enforced at application logic level, not DB level
    reason: text("reason"),

    // What changed, e.g. { "income_check": ["pending", "verified"] }
    // Never holds secrets, full account numbers or document contents
    details: jsonb("details"),

    // Timestamps
    // Append-only audit log: rows are never updated, so no updated_at
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("admin_actions_target_idx").on(t.target_type, t.target_id),
    index("admin_actions_application_idx").on(t.application_id, t.created_at),
    index("admin_actions_admin_idx").on(t.admin_user_id, t.created_at),
  ],
);

// ─── Types ────────────────────────────────────────────────────────────────────

export type AdminAction = typeof admin_actions.$inferSelect;
export type NewAdminAction = typeof admin_actions.$inferInsert;
export type AdminActionType = AdminAction["action_type"];
export type AdminTargetType = AdminAction["target_type"];
