import { Router } from "express";
import { validate } from "../../middleware/validate";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { errorHandler } from "../../middleware/errorHandler";
import { createLandlordSchema, validateLandlordSchema } from "./landlord.types";
import {
  CreateLandlord,
  getLandlordById,
  updateLandlordById,
  verifyLandlord,
} from "./landlord.controller";
import { bankVerificationLimiter } from "../../middleware/rateLimiter";

export const landLordRouter = Router();

landLordRouter.post(
  "/",
  validate(createLandlordSchema),
  authenticate,
  authorize("landlord"),
  CreateLandlord,
);
landLordRouter.get(
  "/:id",
  authenticate,
  authorize("landlord"),
  getLandlordById,
);
landLordRouter.put(
  "/:id",
  authenticate,
  authorize("landlord"),
  updateLandlordById,
);
landLordRouter.put(
  "/:id/verify",
  authenticate,
  authorize("admin"),
  bankVerificationLimiter,
  verifyLandlord,
);
