import { z } from "zod";
import { paginationFields } from "../../utils/validators";

export const listNotificationsQuerySchema = z.object({
  ...paginationFields,
  // ?unread=true → only unread. Query values are strings, so it's compared as text
  unread: z.enum(["true", "false"]).optional(),
});

export const notificationIdParamSchema = z.object({
  id: z.string().uuid("Invalid notification id"),
});

export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;
export type NotificationIdParams = z.infer<typeof notificationIdParamSchema>;
