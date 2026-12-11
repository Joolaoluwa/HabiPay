import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import {
  adminIdParamSchema,
  flagApplicationSchema,
  listActionsQuerySchema,
  queueQuerySchema,
  userStatusSchema,
} from "./admin.types";
import {
  flagApplication,
  getDashboard,
  getQueue,
  listAdminActions,
  updateUserStatus,
} from "./admin.controller";

// Mounted at /api/v1/admin. Every route is admin only, so the check is applied
// once for the whole router. That's safe here because this router has its own
// mount path, so router.use() can't leak onto other routers
export const adminRouter = Router();

adminRouter.use(authenticate, authorize("admin"));

const idParam = validate(adminIdParamSchema, "params");

adminRouter.get("/dashboard", getDashboard);
adminRouter.get("/queue", validate(queueQuerySchema, "query"), getQueue);
adminRouter.get("/actions", validate(listActionsQuerySchema, "query"), listAdminActions);
adminRouter.post("/applications/:id/flag", idParam, validate(flagApplicationSchema), flagApplication);
adminRouter.patch("/users/:id/status", idParam, validate(userStatusSchema), updateUserStatus);
