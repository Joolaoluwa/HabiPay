import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import {
  approveApplicationSchema,
  decisionParamSchema,
  declineApplicationSchema,
  listOffersQuerySchema,
  offerIdParamSchema,
} from "./financing-offers.types";
import {
  acceptOffer,
  approveApplication,
  declineApplication,
  getOfferById,
  listOffers,
  rejectOffer,
} from "./financing-offers.controller";

// ─── Offers: mounted at /api/v1/financing-offers ──────────────────────────────
// Tenants (their own) and admins. Landlords see the application status, not the offer

export const offerRouter = Router();

const offerParam = validate(offerIdParamSchema, "params");
const tenantOrAdmin = authorize("tenant", "admin");

offerRouter.get("/", authenticate, tenantOrAdmin, validate(listOffersQuerySchema, "query"), listOffers);
offerRouter.get("/:id", authenticate, tenantOrAdmin, offerParam, getOfferById);
offerRouter.post("/:id/accept", authenticate, authorize("tenant"), offerParam, acceptOffer);
offerRouter.post("/:id/reject", authenticate, authorize("tenant"), offerParam, rejectOffer);

// ─── Admin decision: mounted at /api/v1/applications/:id ──────────────────────
// mergeParams: true lets this router read :id from the mount path

export const decisionRouter = Router({ mergeParams: true });

const appParam = validate(decisionParamSchema, "params");

decisionRouter.post(
  "/approve",
  authenticate,
  authorize("admin"),
  appParam,
  validate(approveApplicationSchema),
  approveApplication,
);
decisionRouter.post(
  "/decline",
  authenticate,
  authorize("admin"),
  appParam,
  validate(declineApplicationSchema),
  declineApplication,
);
