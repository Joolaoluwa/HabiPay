import { Router, Request, Response, NextFunction } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import { handleDocumentBatchUpload } from "../../middleware/upload";
import { AppError } from "../../utils/appresponse";
import { TokenPayload } from "../auth/auth.service";
import {
  documentIdParamSchema,
  documentVerificationSchema,
  listDocumentsQuerySchema,
  uploadDocumentsSchema,
} from "./documents.types";
import {
  deleteDocument,
  getDocumentById,
  listDocuments,
  reviewDocument,
  uploadDocuments,
} from "./documents.controller";
import { documentUploadLimiter } from "../../middleware/rateLimiter";

// Mounted at /api/v1/documents
export const documentRouter = Router();

const idParam = validate(documentIdParamSchema, "params");

// The upload chain, shared with POST /users/:id/documents.
// handleDocumentUpload runs before validate, because a multipart body only
// exists once multer has parsed it
export const documentUploadChain = [
  authenticate,
  authorize("tenant", "landlord"),
  handleDocumentBatchUpload,
  validate(uploadDocumentsSchema),
  uploadDocuments,
];

documentRouter.post("/", documentUploadLimiter, ...documentUploadChain);
documentRouter.get(
  "/",
  authenticate,
  authorize("tenant", "landlord", "admin"),
  validate(listDocumentsQuerySchema, "query"),
  listDocuments,
);
documentRouter.get(
  "/:id",
  authenticate,
  authorize("tenant", "landlord", "admin"),
  idParam,
  getDocumentById,
);
documentRouter.patch(
  "/:id/verification",
  authenticate,
  authorize("admin"),
  idParam,
  validate(documentVerificationSchema),
  reviewDocument,
);
documentRouter.delete(
  "/:id",
  authenticate,
  authorize("tenant", "landlord"),
  idParam,
  deleteDocument,
);

// ─── For the users router ─────────────────────────────────────────────────────

// POST /users/:id/documents (founder route) is the same upload, but the id in
// the path must be the caller. /users/:id uses the users.id, so it's compared
// with the token directly
export function requireSelf(req: Request, _res: Response, next: NextFunction) {
  if (req.params.id !== (req.user as TokenPayload).id) {
    return next(new AppError(404, "User not found"));
  }
  return next();
}
