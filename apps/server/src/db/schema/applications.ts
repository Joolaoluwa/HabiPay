import { sql } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  uuid,
  decimal,
  integer,
  timestamp,
  index,
  uniqueIndex,
  boolean,
  text,
} from "drizzle-orm/pg-core";
import { tenantProfiles } from "./tenant-profiles";
import { properties } from "./properties";

// ─── Enums ────────────────────────────────────────────────────────────────────

export const applicationStatusEnum = pgEnum("application_status", [
  "draft", // tenant started but has not formally submitted
  "submitted", // tenant submitted, awaiting admin review
  "under_review", // admin is actively reviewing
  "approved", // application approved, financing offer will be created
  "declined", // admin declined the application
  "cancelled", // tenant withdrew the application before a decision
]);

// financed:     the tenant pays a down payment; HabiPay pays the rest and the
//               tenant repays it in monthly installments
// full_payment: the tenant pays the whole lease rent upfront; no financing,
//               no fee, no installments. Same checks as financed (founder)
export const applicationPaymentPlanEnum = pgEnum("application_payment_plan", [
  "financed",
  "full_payment",
]);
// ─── Table ────────────────────────────────────────────────────────────────────

export const applications = pgTable(
  "applications",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    // Relationships
    // RESTRICT on all — application records must not be orphaned
    // Landlord details are retrieved by joining: applications → properties → landlords
    tenant_id: uuid("tenant_id")
      .notNull()
      .references(() => tenantProfiles.id, { onDelete: "restrict" }),

    property_id: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "restrict" }),

    // ── Terms — all calculated on the server, never taken from the request ───
    // Stored with the application, so a later change to financing.ts never
    // changes terms the tenant has already applied on.
    // Decimals throughout, never float
    payment_plan: applicationPaymentPlanEnum("payment_plan")
      .notNull()
      .default("financed"),
    // Rent for the whole lease: annual_rent × lease months ÷ 12
    requested_rent_amount: decimal("requested_rent_amount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    // The only amount the tenant chooses (at least the minimum down payment)
    tenant_down_payment: decimal("tenant_down_payment", {
      precision: 15,
      scale: 2,
    }).notNull(),
    // What HabiPay pays the landlord: rent − down payment
    requested_financing_amount: decimal("requested_financing_amount", {
      precision: 15,
      scale: 2,
    }).notNull(),

    // Copied from the property, because repayment runs over the lease period
    lease_duration_months: integer("lease_duration_months").notNull(),
    // The rate in force when the terms were calculated, e.g. 0.2000 for 20%
    fee_rate: decimal("fee_rate", { precision: 5, scale: 4 }).notNull(),
    fee_amount: decimal("fee_amount", { precision: 15, scale: 2 }).notNull(),
    // financing amount + fee
    total_repayable: decimal("total_repayable", {
      precision: 15,
      scale: 2,
    }).notNull(),
    // total ÷ lease months, rounded up; the last installment absorbs the difference
    monthly_installment: decimal("monthly_installment", {
      precision: 15,
      scale: 2,
    }).notNull(),

    // Status
    application_status: applicationStatusEnum("application_status")
      .notNull()
      .default("draft"),
    // The admin's check that the bank balance covers the down payment. null = not checked yet
    down_payment_funds_confirmed: boolean("down_payment_funds_confirmed"),
    decision_reason: text("decision_reason"), // optional, for declined applications

    // Audit timestamps — nullable, set when the event actually occurs
    // submitted_at also sets queue priority between applications on one property
    submitted_at: timestamp("submitted_at"),
    reviewed_at: timestamp("reviewed_at"),
    cancelled_at: timestamp("cancelled_at"),

    // Timestamps
    created_at: timestamp("created_at").notNull().defaultNow(),
    updated_at: timestamp("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("applications_tenant_idx").on(t.tenant_id),
    index("applications_property_idx").on(t.property_id, t.submitted_at),
    index("applications_status_idx").on(t.application_status),
    // One open application per tenant per property, enforced by Postgres itself.
    // Declined and cancelled ones don't count, so a tenant can apply again later
    uniqueIndex("applications_one_open_per_tenant_property")
      .on(t.tenant_id, t.property_id)
      .where(
        sql`${t.application_status} in ('draft', 'submitted', 'under_review', 'approved')`,
      ),
  ],
);

// ─── Types ────────────────────────────────────────────────────────────────────

export type Application = typeof applications.$inferSelect;
export type NewApplication = typeof applications.$inferInsert;
export type ApplicationStatus = Application["application_status"];
export type PaymentPlan = Application["payment_plan"];
