import { and, eq } from "drizzle-orm";
import { db } from "../../config/db";
import { notifications, NotificationType } from "../../db/schema/notifications";
import { users } from "../../db/schema/users";
import { sendEmail } from "../../utils/otp"; // the file that holds sendOtpEmail; adjust the path
import { TEMPLATES, TemplateVars, toHtml } from "./notifications.templates";

type NotifyOptions = {
  // Makes this message one-off: a second notify() with the same key does nothing.
  // Used by the daily job, e.g. "reminder:7:<installment id>"
  dedupeKey?: string;
  // Also send it by email (default true). In-app is always written
  email?: boolean;
};

// Writes the in-app notification and sends the email. NEVER throws: a failed
// notification must not undo the approval or payment that triggered it.
// Call it AFTER the main change has committed, without awaiting:
//   void notify(userId, "offer_issued", { property, upfront, expires_at });
export async function notify(
  userId: string,
  type: NotificationType,
  vars: TemplateVars,
  options: NotifyOptions = {},
): Promise<void> {
  try {
    const [user] = await db
      .select({ email: users.email, name: users.full_name })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) return;

    const message = TEMPLATES[type]({ name: user.name, ...vars });
    const key = (channel: string) =>
      options.dedupeKey ? `${options.dedupeKey}:${channel}` : undefined;

    // ── In-app: storing it is delivering it ──────────────────────────────────
    const inApp = await db
      .insert(notifications)
      .values({
        user_id: userId,
        channel: "in_app",
        notification_type: type,
        subject: message.subject,
        message: message.text,
        sent_status: "sent",
        sent_at: new Date(),
        dedupe_key: key("in_app"),
      })
      .onConflictDoNothing({ target: notifications.dedupe_key })
      .returning({ id: notifications.id });

    // Same dedupe key as before: this message was already sent once
    if (options.dedupeKey && inApp.length === 0) return;
    if (options.email === false) return;

    // ── Email: recorded as pending, then sent, then marked ───────────────────
    const [row] = await db
      .insert(notifications)
      .values({
        user_id: userId,
        channel: "email",
        notification_type: type,
        subject: message.subject,
        message: message.text,
        dedupe_key: key("email"),
      })
      .onConflictDoNothing({ target: notifications.dedupe_key })
      .returning({ id: notifications.id });
    if (!row) return;

    try {
      await sendEmail({
        to: user.email,
        subject: message.subject,
        text: message.text,
        html: toHtml(message),
      }).catch((err) => {
        console.error(
          `Email send failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      await db
        .update(notifications)
        .set({ sent_status: "sent", sent_at: new Date() })
        .where(eq(notifications.id, row.id));
    } catch (err) {
      await db
        .update(notifications)
        .set({
          sent_status: "failed",
          failure_reason:
            err instanceof Error ? err.message.slice(0, 500) : "Send failed",
        })
        .where(eq(notifications.id, row.id));
    }
  } catch (err) {
    console.error(
      `notify(${type}) failed for user ${userId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

// ─── Inbox ────────────────────────────────────────────────────────────────────

export async function markRead(userId: string, notificationId: string) {
  const [row] = await db
    .update(notifications)
    .set({ read_at: new Date() })
    .where(
      and(
        eq(notifications.id, notificationId),
        eq(notifications.user_id, userId),
        eq(notifications.channel, "in_app"),
      ),
    )
    .returning();
  return row;
}
