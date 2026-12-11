import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import { handleDocumentBatchUpload } from "../../middleware/upload";
import { uploadDocumentsSchema } from "../documents/documents.types";
import { uploadDocuments } from "../documents/documents.controller";
import {
  applicationIdParamSchema,
  createApplicationSchema,
  listApplicationsQuerySchema,
  updateApplicationSchema,
} from "./applications.types";
import {
  applicationUploadGuard,
  cancelApplication,
  createApplication,
  getApplicationById,
  listApplications,
  submitApplication,
  updateApplication,
} from "./applications.controller";
import {
  approveApplicationSchema,
  declineApplicationSchema,
} from "../financing-offers/financing-offers.types";
import {
  approveApplication,
  declineApplication,
} from "../financing-offers/financing-offers.controller";

// Mounted at /api/v1/applications
export const applicationRouter = Router();

const tenant = authorize("tenant");
const anyRole = authorize("tenant", "landlord", "admin");
const idParam = validate(applicationIdParamSchema, "params");

applicationRouter.post(
  "/",
  authenticate,
  tenant,
  validate(createApplicationSchema),
  createApplication,
);
applicationRouter.get(
  "/",
  authenticate,
  anyRole,
  validate(listApplicationsQuerySchema, "query"),
  listApplications,
);
applicationRouter.get(
  "/:id",
  authenticate,
  anyRole,
  idParam,
  getApplicationById,
);
applicationRouter.put(
  "/:id",
  authenticate,
  tenant,
  idParam,
  validate(updateApplicationSchema),
  updateApplication,
);
applicationRouter.post(
  "/:id/submit",
  authenticate,
  tenant,
  idParam,
  submitApplication,
);
applicationRouter.post(
  "/:id/cancel",
  authenticate,
  tenant,
  idParam,
  cancelApplication,
);

// The shared document upload, tied to this application.
// The guard runs before multer, so no file is read for an application that
// isn't the caller's or can't take documents
applicationRouter.post(
  "/:id/documents/batch",
  authenticate,
  tenant,
  idParam,
  applicationUploadGuard,
  handleDocumentBatchUpload,
  validate(uploadDocumentsSchema),
  uploadDocuments,
);

applicationRouter.patch(
  "/:id/approve",
  authenticate,
  authorize("admin"),
  idParam,
  validate(approveApplicationSchema),
  approveApplication,
);
applicationRouter.patch(
  "/:id/decline",
  authenticate,
  authorize("admin"),
  idParam,
  validate(declineApplicationSchema),
  declineApplication,
);
