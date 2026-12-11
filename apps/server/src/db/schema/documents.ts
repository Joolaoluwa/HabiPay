import {
  pgTable,
  pgEnum,
  uuid,
  varchar,
  text,
  integer,
  timestamp,
  index,
} from "drizzle-orm/pg-core";
import { users } from "./users";
import { applications } from "./applications";
import { properties } from "./properties";

// ─── Enums ────────────────────────────────────────────────────────────────────

// New values are appended, never inserted in the middle.
// Which role may upload which type is decided in documents.service.ts
export const documentTypeEnum = pgEnum("document_type", [
  "id_card",
  "bank_statement", // 3 months minimum (risk procedure)
  "employment_letter",
  "tenancy_agreement",
  "payslip",
  "contract_agreement", // contract tenants
  "business_registration", // self-employed: CAC or another business ID
  // "ownership_proof", // landlords: C of O, deed of assignment, purchase receipt
]);

// Postgres type name "verification_status". Belongs to documents only:
// the tenant and landlord enums have their own names
export const verificationStatusEnum = pgEnum("verification_status", [
  "pending",
  "verified",
  "rejected",
]);

// ─── Table ────────────────────────────────────────────────────────────────────

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    // Relationship — many documents belong to one user
    // Stored here (not only via the application) because KYC documents such as
    // an ID card are uploaded by the user before any application exists
    // RESTRICT: user cannot be deleted while documents exist
    // Deactivate via users.status instead of hard deleting
    user_id: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),

    // Relationship — a document may be attached to one application
    // Nullable: KYC documents are not tied to a specific application
    // RESTRICT: an application cannot be deleted while documents reference it
    application_id: uuid("application_id").references(() => applications.id, {
      onDelete: "restrict",
    }),

    // Relationship — set for ownership_proof and tenancy_agreement,
    // which describe one property
    property_id: uuid("property_id").references(() => properties.id, {
      onDelete: "restrict",
    }),

    // Document details
    document_type: documentTypeEnum("document_type").notNull(),

    // Storage (was file_url). The Cloudinary public_id of a PRIVATE file.
    // Never a URL: clients only ever get a signed link that expires in minutes
    storage_key: text("storage_key").notNull().unique(),
    format: varchar("format", { length: 10 }).notNull(), // pdf, jpg, png (from Cloudinary)
    mime_type: varchar("mime_type", { length: 50 }).notNull(), // detected from the file's bytes
    bytes: integer("bytes").notNull(),
    // Shown to the owner and admins. Never used to build a storage path
    original_name: varchar("original_name", { length: 255 }).notNull(),

    // Status
    // pending → admin reviews → verified or rejected
    // Enforced at application logic level, not DB level
    verification_status: verificationStatusEnum("verification_status")
      .notNull()
      .default("pending"),
    verification_reason: text("verification_reason"), // required when rejected
    verified_by: uuid("verified_by").references(() => users.id, {
      onDelete: "restrict",
    }),
    verified_at: timestamp("verified_at"),

    // Timestamps
    // uploaded_at is the creation time, so no separate created_at
    uploaded_at: timestamp("uploaded_at").notNull().defaultNow(),
    // Changes when verification_status changes (review timeline)
    updated_at: timestamp("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("documents_user_type_idx").on(t.user_id, t.document_type),
    index("documents_status_idx").on(t.verification_status),
    index("documents_property_idx").on(t.property_id),
    index("documents_application_idx").on(t.application_id),
  ],
);

// ─── Types ────────────────────────────────────────────────────────────────────

export type Document = typeof documents.$inferSelect;
export type NewDocument = typeof documents.$inferInsert;
export type DocumentType = (typeof documentTypeEnum.enumValues)[number];
