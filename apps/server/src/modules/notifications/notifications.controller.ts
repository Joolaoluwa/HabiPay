import { Request, Response, NextFunction } from "express";
import { timingSafeEqual } from "crypto";
import { and, count, desc, eq, isNull, SQL } from "drizzle-orm";
import { TokenPayload } from "../auth/auth.service";
import { db } from "../../config/db";
import { notifications } from "../../db/schema/notifications";
import { AppError } from "../../utils/appresponse";
import { pageMeta } from "../../utils/validators";
import { ListNotificationsQuery, NotificationIdParams } from "./notifications.types";
import { markRead } from "./notifications.service";
import { runDailyJobs } from "./notifications.jobs";

// What a user sees of their own notification
const inboxColumns = {
  id: notifications.id,
  notification_type: notifications.notification_type,
  subject: notifications.subject,
  message: notifications.message,
  read_at: notifications.read_at,
  created_at: notifications.created_at,
};

// ═══ The user's inbox (any signed-in user, their own only) ════════════════════

// GET /notifications
export async function listMyNotifications(req: Request, res: Response, next: NextFunction) {
  try {
    const requester = req.user as TokenPayload;
    const q = res.locals.query as ListNotificationsQuery;

    const conditions: (SQL | undefined)[] = [
      eq(notifications.user_id, requester.id),
      eq(notifications.channel, "in_app"), // the inbox; email copies aren't listed twice
    ];
    if (q.unread === "true") conditions.push(isNull(notifications.read_at));

    const where = and(...conditions);
    const [rows, [totalRow]] = await Promise.all([
      db.select(inboxColumns).from(notifications).where(where)
        .orderBy(desc(notifications.created_at), desc(notifications.id))
        .limit(q.limit).offset((q.page - 1) * q.limit),
      db.select({ total: count() }).from(notifications).where(where),
    ]);

    return res.status(200).json({ success: true, data: rows, pagination: pageMeta(q.page, q.limit, totalRow?.total ?? 0) });
  } catch (err) {
    return next(err);
  }
}

// GET /notifications/unread-count — for the bell icon's badge
export async function unreadCount(req: Request, res: Response, next: NextFunction) {
  try {
    const requester = req.user as TokenPayload;
    const [row] = await db
      .select({ total: count() })
      .from(notifications)
      .where(
        and(
          eq(notifications.user_id, requester.id),
          eq(notifications.channel, "in_app"),
          isNull(notifications.read_at),
        ),
      );
    return res.status(200).json({ success: true, data: { unread: row?.total ?? 0 } });
  } catch (err) {
    return next(err);
  }
}

// PATCH /notifications/:id/read
export async function readNotification(req: Request, res: Response, next: NextFunction) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as NotificationIdParams;

    // Only the owner's own in-app notification; anything else is a 404
    const row = await markRead(requester.id, id);
    if (!row) return next(new AppError(404, "Notification not found"));

    return res.status(200).json({ success: true, data: { id: row.id, read_at: row.read_at } });
  } catch (err) {
    return next(err);
  }
}

// PATCH /notifications/read-all
export async function readAllNotifications(req: Request, res: Response, next: NextFunction) {
  try {
    const requester = req.user as TokenPayload;
    const updated = await db
      .update(notifications)
      .set({ read_at: new Date() })
      .where(
        and(
          eq(notifications.user_id, requester.id),
          eq(notifications.channel, "in_app"),
          isNull(notifications.read_at),
        ),
      )
      .returning({ id: notifications.id });

    return res.status(200).json({ success: true, data: { marked_read: updated.length } });
  } catch (err) {
    return next(err);
  }
}

// ═══ The daily job (called by the scheduler, not by users) ════════════════════

// No user token here: the scheduler proves itself with a shared secret header.
// .env: JOB_SECRET — a long random string, also stored in the scheduler
export function requireJobSecret(req: Request, _res: Response, next: NextFunction) {
  const expected = process.env.JOB_SECRET;
  const given = req.header("x-job-secret");
  const ok =
    !!expected &&
    !!given &&
    given.length === expected.length &&
    timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  // 404, not 401: to anyone without the secret, this route doesn't exist
  return ok ? next() : next(new AppError(404, "Route not found"));
}

// POST /internal/jobs/daily
export async function runDailyJob(_req: Request, res: Response, next: NextFunction) {
  try {
    const started = Date.now();
    const result = await runDailyJobs();
    console.log("Daily job finished", result);
    return res.status(200).json({ success: true, data: { ...result, took_ms: Date.now() - started } });
  } catch (err) {
    return next(err);
  }
}
