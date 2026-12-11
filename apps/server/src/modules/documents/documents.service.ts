import { and, count, eq } from "drizzle-orm";
import { db } from "../../config/db";
import { documents, Document, DocumentType } from "../../db/schema/documents";
import { properties } from "../../db/schema/properties";
import { TokenPayload } from "../auth/auth.service";
import { getLandlordForUser } from "../properties/properties.service";

// ─── Rules ────────────────────────────────────────────────────────────────────

// Which role may upload which document type
export const ALLOWED_TYPES: Record<"tenant" | "landlord", DocumentType[]> = {
  tenant: [
    "id_card",
    "bank_statement",
    "employment_letter",
    "payslip",
    "contract_agreement",
    "business_registration",
  ],
  landlord: ["id_card", "tenancy_agreement"],
};

// Types that describe one property, so property_id is required for them
export const PROPERTY_SCOPED: DocumentType[] = ["tenancy_agreement"];

// Stops one user filling storage with uploads of the same kind
export const MAX_PER_TYPE = 10;

export const DOCUMENT_FOLDER = (userId: string) =>
  `habipay/documents/${userId}`;

// ─── Checks ───────────────────────────────────────────────────────────────────

// Owner or admin. Everyone else gets a 404 from the caller
export function canAccessDocument(requester: TokenPayload, doc: Document) {
  return requester.role === "admin" || doc.user_id === requester.id;
}

// Does this landlord user own this property? Used for property-scoped uploads
export async function landlordOwnsProperty(userId: string, propertyId: string) {
  const landlord = await getLandlordForUser(userId);
  if (!landlord) return false;

  const [property] = await db
    .select({ landlord_id: properties.landlord_id })
    .from(properties)
    .where(eq(properties.id, propertyId))
    .limit(1);

  return property?.landlord_id === landlord.id;
}

export async function countOfType(userId: string, type: DocumentType) {
  const [row] = await db
    .select({ total: count() })
    .from(documents)
    .where(
      and(eq(documents.user_id, userId), eq(documents.document_type, type)),
    );
  return row?.total ?? 0;
}

// Owners may delete only documents that haven't been verified.
// TODO (applications phase): also block deletion while the document is attached
// to an application that is submitted, under review or approved
export function deletionBlockedReason(doc: Document): string | null {
  if (doc.verification_status === "verified") {
    return "A verified document cannot be deleted";
  }
  return null;
}

// ─── Response shape ───────────────────────────────────────────────────────────

// storage_key and format are internal: clients only ever get a signed URL
export const documentColumns = {
  id: documents.id,
  user_id: documents.user_id,
  property_id: documents.property_id,
  application_id: documents.application_id,
  document_type: documents.document_type,
  original_name: documents.original_name,
  mime_type: documents.mime_type,
  bytes: documents.bytes,
  verification_status: documents.verification_status,
  verification_reason: documents.verification_reason,
  verified_at: documents.verified_at,
  created_at: documents.uploaded_at,
  updated_at: documents.updated_at,
};
