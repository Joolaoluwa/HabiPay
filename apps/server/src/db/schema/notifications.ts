import {
  pgTable,
  pgEnum,
  uuid,
  varchar,
  text,
  timestamp,
  index,
} from "drizzle-orm/pg-core";
import { users } from "./users";

// ─── Enums ────────────────────────────────────────────────────────────────────

// New values are appended, never inserted in the middle
export const notificationChannelEnum = pgEnum("notification_channel", [
  "sms",
  "email",
  "whatsapp",
  "in_app", // the user's inbox in the app (the bell icon)
]);

export const notificationTypeEnum = pgEnum("notification_type", [
  "approval",
  "repayment_reminder",
  "payment_success",
  "payment_failed",
  "application_submitted",
  "application_declined",
  "offer_issued",
  "offer_expiring",
  "document_rejected",
  "verification_updated",
  "payout_paid",
  "installment_late",
  "referral_update",
]);

// The doc gives no values for sent_status
export const sentStatusEnum = pgEnum("sent_status", [
  "pending",
  "sent",
  "failed",
]);

// ─── Table ────────────────────────────────────────────────────────────────────

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    // Relationship — many notifications belong to one user
    // RESTRICT: this is an audit trail of communications, so it must outlive
    // any cleanup; deactivate via users.status instead of hard deleting
    user_id: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),

    // How and why the user was contacted
    channel: notificationChannelEnum("channel").notNull(),
    notification_type: notificationTypeEnum("notification_type").notNull(),

    // Content
    // Nullable: sms and whatsapp messages have no subject line
    subject: varchar("subject", { length: 255 }),
    // The exact text sent, kept as sent so the audit trail never changes
    message: text("message").notNull(),

    // Status
    // pending (queued) → sent (provider accepted it) or failed.
    // In-app notifications are written as sent: storing them is delivering them
    // Enforced at application logic level, not DB level
    sent_status: sentStatusEnum("sent_status").notNull().default("pending"),
    // Why sending failed (e.g. the mail server's error), for whoever investigates
    failure_reason: text("failure_reason"),

    // Stops the daily job sending the same message twice, e.g.
    // "reminder:7:<installment id>:email". Unique, but nullable: one-off
    // notifications don't need one (Postgres allows many NULLs)
    dedupe_key: varchar("dedupe_key", { length: 200 }).unique(),

    // Nullable: only set once the message has actually been sent
    sent_at: timestamp("sent_at"),
    // In-app only: when the user opened it. Null = unread
    read_at: timestamp("read_at"),

    // Timestamps
    // created_at (queued), sent_at (delivered) and read_at (opened) form the
    // timeline, so no updated_at
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // The inbox query: a user's in-app notifications, newest first, unread first
    index("notifications_inbox_idx").on(
      t.user_id,
      t.channel,
      t.read_at,
      t.created_at,
    ),
    index("notifications_status_idx").on(t.sent_status),
  ],
);

// ─── Types ────────────────────────────────────────────────────────────────────

export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;
export type NotificationType = Notification["notification_type"];
