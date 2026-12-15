import {
  pgTable,
  pgEnum,
  uuid,
  integer,
  decimal,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { applications } from "./applications";
import { users } from "./users";

// ─── Enums ────────────────────────────────────────────────────────────────────

export const offerStatusEnum = pgEnum("offer_status", [
  "pending",
  "accepted",
  "rejected",
  "expired",
]);

// ─── Table ────────────────────────────────────────────────────────────────────

export const financing_offers = pgTable(
  "financing_offers",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    // Relationship — many offers can belong to one application
    // (an offer can be rejected or expire, then a fresh offer is issued)
    // RESTRICT: an application cannot be deleted while offers exist,
    // because offers are the commercial/audit record of what was promised
    application_id: uuid("application_id")
      .notNull()
      .references(() => applications.id, { onDelete: "restrict" }),

    // Approved terms — stored as decimal, never float
    // These are the FINAL approved figures and may differ from what the tenant
    // requested on the application, so they are stored here and not derived
    approved_rent_amount: decimal("approved_rent_amount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    approved_financing_amount: decimal("approved_financing_amount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    down_payment_amount: decimal("down_payment_amount", {
      precision: 15,
      scale: 2,
    }).notNull(),

    // Cost of financing
    // total_repayment_amount = approved_financing_amount + financing_fee
    // Calculated at application logic level and stored as a snapshot,
    // so later changes to fee rules never rewrite an existing offer
    financing_fee: decimal("financing_fee", {
      precision: 15,
      scale: 2,
    }).notNull(),
    total_repayment_amount: decimal("total_repayment_amount", {
      precision: 15,
      scale: 2,
    }).notNull(),

    // Repayment plan
    // monthly_installment ≈ total_repayment_amount / repayment_months
    // repayment_schedules rows are generated from these values on acceptance
    repayment_months: integer("repayment_months").notNull(),
    monthly_installment: decimal("monthly_installment", {
      precision: 15,
      scale: 2,
    }).notNull(),
    fee_rate: decimal("fee_rate", { precision: 5, scale: 4 }).notNull(),

    // Status
    // pending → tenant accepts → accepted (accepted_at set)
    // pending → tenant declines → rejected
    // pending → validity window passes → expired
    // Enforced at application logic level, not DB level
    offer_status: offerStatusEnum("offer_status").notNull().default("pending"),

    terms_snapshot: jsonb("terms_snapshot").notNull(),
    // Timestamps
    // The admin who approved the application and issued this offer
    issued_by: uuid("issued_by").references(() => users.id, {
      onDelete: "restrict",
    }),

    created_at: timestamp("created_at").notNull().defaultNow(),
    // Nullable: only set once the tenant accepts the offer
    expires_at: timestamp("expires_at").notNull(),
    // Nullable: set when the tenant accepts or rejects
    responded_at: timestamp("responded_at"),
    // Nullable: only set once the tenant accepts the offer

    accepted_at: timestamp("accepted_at"),
  },
  (t) => [
    index("financing_offers_application_idx").on(t.application_id),
    index("financing_offers_status_expiry_idx").on(
      t.offer_status,
      t.expires_at,
    ),
    // At most one open offer per application, enforced by Postgres
    uniqueIndex("financing_offers_one_open_per_application")
      .on(t.application_id)
      .where(sql`${t.offer_status} in ('pending', 'accepted')`),
  ],
);

// ─── Types ────────────────────────────────────────────────────────────────────

export type FinancingOffer = typeof financing_offers.$inferSelect;
export type NewFinancingOffer = typeof financing_offers.$inferInsert;
export type OfferStatus = FinancingOffer["offer_status"];
