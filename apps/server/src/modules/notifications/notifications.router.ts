import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { listNotificationsQuerySchema, notificationIdParamSchema } from "./notifications.types";
import {
  listMyNotifications,
  readAllNotifications,
  readNotification,
  requireJobSecret,
  runDailyJob,
  unreadCount,
} from "./notifications.controller";

// ─── The inbox: mounted at /api/v1/notifications ──────────────────────────────
// Every signed-in user (tenant, landlord, admin) has one

export const notificationRouter = Router();

notificationRouter.get("/", authenticate, validate(listNotificationsQuerySchema, "query"), listMyNotifications);
// Registered before /:id routes so these aren't read as ids
notificationRouter.get("/unread-count", authenticate, unreadCount);
notificationRouter.patch("/read-all", authenticate, readAllNotifications);
notificationRouter.patch(
  "/:id/read",
  authenticate,
  validate(notificationIdParamSchema, "params"),
  readNotification,
);

// ─── Scheduled jobs: mounted at /api/v1/internal/jobs ─────────────────────────
// Called once a day by the scheduler with the x-job-secret header

export const jobRouter = Router();

jobRouter.post("/daily", requireJobSecret, runDailyJob);
