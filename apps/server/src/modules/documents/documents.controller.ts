import { Request, Response, NextFunction } from "express";
import { and, count, desc, eq, SQL } from "drizzle-orm";
import { TokenPayload } from "../auth/auth.service";
import { db } from "../../config/db";
import { documents, DocumentType } from "../../db/schema/documents";
import { AppError } from "../../utils/appresponse";
import { pageMeta } from "../../utils/validators";
import { BatchFile } from "../../middleware/upload";
import {
  UploadedDocument,
  deletePrivateFile,
  signedDocumentUrl,
  uploadPrivateFile,
} from "../../utils/cloudinary";
import {
  DocumentIdParams,
  DocumentVerificationInput,
  ListDocumentsQuery,
  UploadDocumentsInput,
} from "./documents.types";
import {
  ALLOWED_TYPES,
  DOCUMENT_FOLDER,
  MAX_PER_TYPE,
  PROPERTY_SCOPED,
  canAccessDocument,
  countOfType,
  deletionBlockedReason,
  documentColumns,
  landlordOwnsProperty,
} from "./documents.service";

const SIGNED_URL_TTL_SECONDS = 300; // 5 minutes

// POST /documents  (multipart/form-data: one field per document type)
//   e.g. id_card=<file>, bank_statement=<file>, bank_statement=<file>
//   plus property_id=<uuid> for ownership_proof / tenancy_agreement
// Also used by POST /users/:id/documents and POST /applications/:id/documents
// One file or several, always the same shape.
// All or nothing: if one file fails, nothing is saved
export async function uploadDocuments(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { property_id } = req.body as UploadDocumentsInput;
    const batch = res.locals.batch as BatchFile[]; // set by handleDocumentBatchUpload
    const role = requester.role as "tenant" | "landlord";
    const types = [...new Set(batch.map((b) => b.type as DocumentType))];

    // ── Every type must be allowed for this role ─────────────────────────────
    const notAllowed = types.filter((t) => !ALLOWED_TYPES[role]?.includes(t));
    if (notAllowed.length > 0) {
      return next(
        new AppError(
          400,
          `A ${requester.role} cannot upload: ${notAllowed.join(", ")}`,
        ),
      );
    }

    // ── property_id: required if any type is property-scoped, rejected otherwise
    const needsProperty = types.some((t) => PROPERTY_SCOPED.includes(t));
    if (needsProperty) {
      if (!property_id) {
        return next(
          new AppError(400, "property_id is required for property documents"),
        );
      }
      if (!(await landlordOwnsProperty(requester.id, property_id))) {
        return next(new AppError(404, "Property not found"));
      }
    } else if (property_id) {
      return next(
        new AppError(400, "property_id is only used for property documents"),
      );
    }

    // ── Per-type limits, counting what's already stored ──────────────────────
    for (const type of types) {
      const incoming = batch.filter((b) => b.type === type).length;
      if ((await countOfType(requester.id, type)) + incoming > MAX_PER_TYPE) {
        return next(
          new AppError(
            400,
            `You can keep at most ${MAX_PER_TYPE} ${type} documents. Delete an old one first`,
          ),
        );
      }
    }

    // ── Upload all; if any fail, remove the ones that succeeded ──────────────
    const results = await Promise.allSettled(
      batch.map((b) =>
        uploadPrivateFile(b.file.buffer, DOCUMENT_FOLDER(requester.id)),
      ),
    );
    const uploaded = results.flatMap((r) =>
      r.status === "fulfilled" ? [r.value] : [],
    );
    if (uploaded.length !== batch.length) {
      await Promise.allSettled(
        uploaded.map((u) => deletePrivateFile(u.public_id)),
      );
      return next(
        new AppError(502, "Document upload failed. Please try again"),
      );
    }

    // ── One insert: every row is saved, or none is ───────────────────────────
    try {
      const rows = await db
        .insert(documents)
        .values(
          batch.map((b, i) => {
            const file = uploaded[i] as UploadedDocument; // same order as batch
            const type = b.type as DocumentType;
            return {
              user_id: requester.id, // always from the token, never from the body
              property_id: PROPERTY_SCOPED.includes(type)
                ? property_id
                : undefined,
              application_id: res.locals.applicationId as string | undefined,
              document_type: type,
              storage_key: file.public_id,
              format: file.format,
              mime_type: b.mime,
              bytes: file.bytes,
              original_name: b.file.originalname.slice(0, 255),
            };
          }),
        )
        .returning(documentColumns);

      return res.status(201).json({ success: true, data: rows });
    } catch (err) {
      // The rows failed after the upload: remove the files so nothing is orphaned
      await Promise.allSettled(
        uploaded.map((u) => deletePrivateFile(u.public_id)),
      );
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

// GET /documents — your own; admins can see everyone's and filter by user
export async function listDocuments(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const q = res.locals.query as ListDocumentsQuery;

    const conditions: (SQL | undefined)[] = [];

    // Scope first; the filters can only narrow it
    if (requester.role === "admin") {
      if (q.user_id) conditions.push(eq(documents.user_id, q.user_id));
    } else {
      conditions.push(eq(documents.user_id, requester.id));
    }

    if (q.document_type)
      conditions.push(eq(documents.document_type, q.document_type));
    if (q.verification_status)
      conditions.push(eq(documents.verification_status, q.verification_status));
    if (q.property_id)
      conditions.push(eq(documents.property_id, q.property_id));
    if (q.application_id)
      conditions.push(eq(documents.application_id, q.application_id));

    const where = and(...conditions);
    const offset = (q.page - 1) * q.limit;

    const [rows, [totalRow]] = await Promise.all([
      db
        .select(documentColumns)
        .from(documents)
        .where(where)
        .orderBy(desc(documents.uploaded_at), desc(documents.id))
        .limit(q.limit)
        .offset(offset),
      db.select({ total: count() }).from(documents).where(where),
    ]);

    return res.status(200).json({
      success: true,
      data: rows,
      pagination: pageMeta(q.page, q.limit, totalRow?.total ?? 0),
    });
  } catch (err) {
    return next(err);
  }
}

// GET /documents/:id — metadata plus a link that expires in 5 minutes
export async function getDocumentById(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as DocumentIdParams;

    const [doc] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, id))
      .limit(1);

    // Not found and not yours look the same, so ids can't be probed
    if (!doc || !canAccessDocument(requester, doc)) {
      return next(new AppError(404, "Document not found"));
    }

    const { storage_key, format, verified_by: _verifiedBy, ...metadata } = doc;

    return res.status(200).json({
      success: true,
      data: {
        ...metadata,
        url: signedDocumentUrl(storage_key, format, SIGNED_URL_TTL_SECONDS),
        url_expires_in_seconds: SIGNED_URL_TTL_SECONDS,
      },
    });
  } catch (err) {
    return next(err);
  }
}

// PATCH /documents/:id/verification (admin only)
export async function reviewDocument(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as DocumentIdParams;
    const { verification_status, reason } =
      req.body as DocumentVerificationInput;

    const [updated] = await db
      .update(documents)
      .set({
        verification_status,
        // Each review replaces the note, so an old rejection reason never outlives a re-review
        verification_reason: reason ?? null,
        verified_by: requester.id,
        verified_at: new Date(),
      })
      .where(eq(documents.id, id))
      .returning(documentColumns);

    if (!updated) return next(new AppError(404, "Document not found"));

    // A verified document is evidence. The admin still sets the tenant's checks
    // with PATCH /tenants/:id/verification once the evidence for a check is complete.
    // TODO (admin phase): write an admin_actions row

    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    return next(err);
  }
}

// DELETE /documents/:id (owner only)
export async function deleteDocument(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as DocumentIdParams;

    const [doc] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, id))
      .limit(1);

    // Owner only: admins review documents, they don't remove a user's evidence
    if (!doc || doc.user_id !== requester.id) {
      return next(new AppError(404, "Document not found"));
    }

    // await works whether deletionBlockedReason is sync or async (it became
    // async with the applications patch; without await, a Promise is always truthy)
    const blocked = await deletionBlockedReason(doc);
    if (blocked) return next(new AppError(409, blocked));

    await db.delete(documents).where(eq(documents.id, id));

    // After the row is gone. If Cloudinary fails, a stray private file is the
    // lesser problem than a row pointing at a missing file
    try {
      await deletePrivateFile(doc.storage_key);
    } catch {
      console.error(`Cloudinary delete failed for document ${doc.id}`);
    }

    return res.status(200).json({ success: true, data: { deleted: doc.id } });
  } catch (err) {
    return next(err);
  }
}
