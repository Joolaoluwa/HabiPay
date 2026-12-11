import { sql } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  uuid,
  decimal,
  integer,
  boolean,
  text,
  jsonb,
  timestamp,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { applications } from "./applications";
import { users } from "./users";

// ─── Enums ────────────────────────────────────────────────────────────────────

export const riskLevelEnum = pgEnum("risk_level", ["low", "medium", "high"]);

export const riskRecommendationEnum = pgEnum("risk_recommendation", [
  "approve",
  "decline",
  "manual_review",
]);

// ─── Table ────────────────────────────────────────────────────────────────────

// Immutable: every evaluation writes a new row. The rules that produce these
// values live in risk.service.ts (assessRisk), the thresholds in config/financing.ts
export const riskAssessments = pgTable(
  "risk_assessments",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    // Relationship — many assessments can exist per application
    // One-to-many: re-run after a document is verified, income updated, etc.
    // RESTRICT: assessment records must not be orphaned
    application_id: uuid("application_id")
      .notNull()
      .references(() => applications.id, { onDelete: "restrict" }),

    // Tracks which assessment is current for this application
    // When a new assessment is created, previous ones are flipped to false
    // (the unique index below guarantees at most one latest per application)
    is_latest: boolean("is_latest").notNull().default(true),

    // ── Snapshot of what the decision was based on ────────────────────────────
    // Not FKs to tenant_profiles: captures what was true at decision time

    // The income used: verified_monthly_income if set, otherwise self-reported
    monthly_income: decimal("monthly_income", {
      precision: 15,
      scale: 2,
    }).notNull(),
    income_verified: boolean("income_verified").notNull(),
    monthly_installment: decimal("monthly_installment", {
      precision: 15,
      scale: 2,
    }).notNull(),

    // Installment ÷ monthly income, e.g. 0.1500 = 15%
    // ≤ 0.35 low | ≤ 0.40 medium | above: high (risk procedure)
    affordability_ratio: decimal("affordability_ratio", {
      precision: 6,
      scale: 4,
    }).notNull(),

    // Headroom under the 40% ceiling, 0–100: 100 × (1 − ratio ÷ 0.40), clamped.
    // 100 = the installment takes nothing; 0 = at or over the ceiling
    affordability_score: integer("affordability_score").notNull(),

    // tenant_profiles.employment_check === 'verified' at decision time
    employer_verified: boolean("employer_verified").notNull().default(false),
    months_at_employer: integer("months_at_employer"), // null if no start date

    // The admin's check that the bank balance covers the down payment.
    // null = not yet checked
    down_payment_confirmed: boolean("down_payment_confirmed"),

    // Credit bureau score, 0–850. Null until a bureau is integrated
    // 0–299: Poor | 300–579: Fair | 580–699: Good | 700–850: Excellent
    credit_score: integer("credit_score"),

    // ── Result ────────────────────────────────────────────────────────────────
    risk_level: riskLevelEnum("risk_level").notNull(),
    recommendation: riskRecommendationEnum("recommendation").notNull(),

    // Why the level is what it is, e.g. {employment_under_6_months, income_unverified}
    reasons: text("reasons")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),

    // The thresholds in force, so a later config change never rewrites this decision
    config_snapshot: jsonb("config_snapshot").notNull(),

    // null = run by the system on submit; otherwise the admin who ran it
    evaluated_by: uuid("evaluated_by").references(() => users.id, {
      onDelete: "restrict",
    }),

    // Optional notes from admin or system
    notes: text("notes"),

    // No updated_at — risk assessments are immutable once written
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("risk_assessments_application_idx").on(
      t.application_id,
      t.created_at,
    ),
    uniqueIndex("risk_assessments_one_latest_idx")
      .on(t.application_id)
      .where(sql`${t.is_latest} = true`),
  ],
);

// ─── Types ────────────────────────────────────────────────────────────────────

export type RiskAssessment = typeof riskAssessments.$inferSelect;
export type NewRiskAssessment = typeof riskAssessments.$inferInsert;
export type RiskLevel = RiskAssessment["risk_level"];
export type RiskRecommendation = RiskAssessment["recommendation"];
