import { z } from "zod";
import {
  documentTypeEnum,
  verificationStatusEnum,
} from "../../db/schema/documents";
import { paginationFields } from "../../utils/validators";

// ─── Upload ───────────────────────────────────────────────────────────────────

// The text fields of the multipart form. The files arrive under field names
// that are their document types (checked by handleDocumentBatchUpload), so the
// only text field is property_id: required for ownership_proof and
// tenancy_agreement, rejected otherwise (checked in the controller).
// One property per request: documents for two properties need two requests
export const uploadDocumentsSchema = z
  .object({
    property_id: z.string().uuid("Invalid property id").optional(),
  })
  .strict();

// ─── Admin review ─────────────────────────────────────────────────────────────

export const documentVerificationSchema = z
  .object({
    verification_status: z.enum(["verified", "rejected"]),
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .strict()
  .refine((b) => b.verification_status !== "rejected" || b.reason, {
    message: "A reason is required when rejecting a document",
    path: ["reason"],
  });

// ─── Query and params ─────────────────────────────────────────────────────────

export const listDocumentsQuerySchema = z.object({
  ...paginationFields,
  document_type: z.enum(documentTypeEnum.enumValues).optional(),
  verification_status: z.enum(verificationStatusEnum.enumValues).optional(),
  property_id: z.string().uuid().optional(),
  application_id: z.string().uuid().optional(),
  // Admins only. Ignored for everyone else, who only ever see their own
  user_id: z.string().uuid().optional(),
});

export const documentIdParamSchema = z.object({
  id: z.string().uuid("Invalid document id"),
});

// ─── Inferred types ───────────────────────────────────────────────────────────

export type UploadDocumentsInput = z.infer<typeof uploadDocumentsSchema>;
export type DocumentVerificationInput = z.infer<
  typeof documentVerificationSchema
>;
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;
export type DocumentIdParams = z.infer<typeof documentIdParamSchema>;
