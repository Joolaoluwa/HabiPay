import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../config/db";
import { FINANCING, riskConfigSnapshot } from "../../config/financing";
import { applications } from "../../db/schema/applications";
import {
  riskAssessments,
  RiskLevel,
  RiskRecommendation,
} from "../../db/schema/risk-assessments";
import {
  tenantProfiles,
  TenantCheck,
  TenantProfile,
} from "../../db/schema/tenant-profiles";
import { AppError } from "../../utils/appresponse";
import { toKobo } from "../../utils/validators";

// ─── Reasons ──────────────────────────────────────────────────────────────────

// Every reason an assessment can carry, with what it means for the admin.
// "raises" is the lowest level the reason forces; "info" changes nothing
export const RISK_REASONS = {
  income_unverified: {
    raises: "medium",
    label: "Income has not been verified from bank statements yet",
  },
  identity_unverified: {
    raises: "medium",
    label: "Identity check is not verified",
  },
  employment_unverified: {
    raises: "medium",
    label: "Employment check is not verified",
  },
  employment_under_6_months: {
    raises: "medium",
    label: "Less than 6 months at the current job or business",
  },
  employment_start_unknown: {
    raises: "medium",
    label: "No employment start date on the profile",
  },
  contract_ends_before_lease: {
    raises: "medium",
    label: "The employment contract ends before the lease does",
  },
  down_payment_funds_unconfirmed: {
    raises: "medium",
    label: "Bank balance not yet checked against the down payment",
  },
  down_payment_funds_insufficient: {
    raises: "high",
    label: "Bank balance does not cover the down payment",
  },
  credit_score_low: {
    raises: "medium",
    label: "Credit score is below the review threshold",
  },
  credit_not_checked: {
    raises: null,
    label: "No credit bureau check (not yet integrated)",
  },
} as const satisfies Record<
  string,
  { raises: RiskLevel | null; label: string }
>;

export type RiskReason = keyof typeof RISK_REASONS;

// ─── Small helpers ────────────────────────────────────────────────────────────

const LEVELS: RiskLevel[] = ["low", "medium", "high"];
const atLeast = (current: RiskLevel, floor: RiskLevel): RiskLevel =>
  LEVELS.indexOf(floor) > LEVELS.indexOf(current) ? floor : current;

const RECOMMENDATION: Record<RiskLevel, RiskRecommendation> = {
  low: "approve",
  medium: "manual_review",
  high: "decline",
};

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

// Whole months from "YYYY-MM-DD" to today; a month only counts once its day has passed
export function monthsSince(start: string, today: Date): number {
  const [y, m, d] = start.split("-").map(Number) as [number, number, number];
  let months =
    (today.getUTCFullYear() - y) * 12 + (today.getUTCMonth() + 1 - m);
  if (today.getUTCDate() < d) months -= 1;
  return Math.max(0, months);
}

function addMonths(date: Date, months: number): Date {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

// ─── The rules (pure: no database, so they're easy to test) ───────────────────

export type RiskInput = {
  monthlyInstallment: string;
  reportedIncome: string | null;
  verifiedIncome: string | null;
  identityCheck: TenantCheck;
  employmentCheck: TenantCheck;
  employmentStartDate: string | null;
  contractEndDate: string | null;
  leaseMonths: number;
  downPaymentFundsConfirmed: boolean | null;
  creditScore: number | null;
  today?: Date;
};

export function assessRisk(input: RiskInput) {
  const today = input.today ?? new Date();

  // ── Income: the verified figure if there is one ────────────────────────────
  const income = input.verifiedIncome ?? input.reportedIncome;
  if (!income || toKobo(income) <= 0) {
    return {
      ok: false as const,
      error: "The tenant has no monthly income on record",
    };
  }
  const incomeVerified = input.verifiedIncome !== null;

  // ── Affordability sets the base level ──────────────────────────────────────
  const ratio = toKobo(input.monthlyInstallment) / toKobo(income);

  let level: RiskLevel =
    ratio <= FINANCING.LOW_RISK_MAX_RATIO
      ? "low"
      : ratio <= FINANCING.MEDIUM_RISK_MAX_RATIO
        ? "medium"
        : "high";

  // ── Everything else can only raise it ──────────────────────────────────────
  const reasons: RiskReason[] = [];

  if (!incomeVerified) reasons.push("income_unverified");
  if (input.identityCheck !== "verified") reasons.push("identity_unverified");
  if (input.employmentCheck !== "verified")
    reasons.push("employment_unverified");

  let monthsAtEmployer: number | null = null;
  if (input.employmentStartDate) {
    monthsAtEmployer = monthsSince(input.employmentStartDate, today);
    if (monthsAtEmployer < FINANCING.MIN_MONTHS_AT_EMPLOYER)
      reasons.push("employment_under_6_months");
  } else {
    reasons.push("employment_start_unknown");
  }

  // Repayment runs over the lease, so the income must outlast it.
  // Measured from today, since the lease starts at payout
  if (
    input.contractEndDate &&
    input.contractEndDate < isoDate(addMonths(today, input.leaseMonths))
  ) {
    reasons.push("contract_ends_before_lease");
  }

  if (input.downPaymentFundsConfirmed === null)
    reasons.push("down_payment_funds_unconfirmed");
  if (input.downPaymentFundsConfirmed === false)
    reasons.push("down_payment_funds_insufficient");

  if (input.creditScore === null) reasons.push("credit_not_checked");
  else if (input.creditScore < FINANCING.CREDIT_SCORE_REVIEW_BELOW)
    reasons.push("credit_score_low");

  for (const reason of reasons) {
    const floor = RISK_REASONS[reason].raises;
    if (floor) level = atLeast(level, floor);
  }

  const score = Math.round(100 * (1 - ratio / FINANCING.MEDIUM_RISK_MAX_RATIO));

  return {
    ok: true as const,
    values: {
      monthly_income: income,
      income_verified: incomeVerified,
      monthly_installment: input.monthlyInstallment,
      affordability_ratio: ratio.toFixed(4),
      affordability_score: Math.min(100, Math.max(0, score)),
      employer_verified: input.employmentCheck === "verified",
      months_at_employer: monthsAtEmployer,
      down_payment_confirmed: input.downPaymentFundsConfirmed,
      credit_score: input.creditScore,
      risk_level: level,
      recommendation: RECOMMENDATION[level],
      reasons,
    },
  };
}

// ─── Credit bureau ────────────────────────────────────────────────────────────

// TODO (once HabiPay subscribes to a bureau, directly or through an aggregator):
// look the tenant up by BVN, with their recorded consent, and return the score.
// Until then every assessment records "credit_not_checked", which doesn't change the level
export async function getCreditScore(
  _tenant: TenantProfile,
): Promise<number | null> {
  return null;
}

// ─── Running an evaluation ────────────────────────────────────────────────────

const EVALUABLE = ["submitted", "under_review"] as const;

// Loads everything, applies the rules, writes a new latest assessment, and moves
// a submitted application to under_review. Never approves or declines: the admin decides
export async function evaluateApplication(
  applicationId: string,
  evaluatedBy: string | null,
  notes?: string,
) {
  const [app] = await db
    .select()
    .from(applications)
    .where(eq(applications.id, applicationId))
    .limit(1);
  if (!app) throw new AppError(404, "Application not found");
  if (!(EVALUABLE as readonly string[]).includes(app.application_status)) {
    throw new AppError(
      409,
      `A ${app.application_status} application can't be evaluated`,
    );
  }

  const [profile] = await db
    .select()
    .from(tenantProfiles)
    .where(eq(tenantProfiles.id, app.tenant_id))
    .limit(1);
  if (!profile) throw new AppError(404, "Tenant profile not found");

  // Outside the transaction: a bureau call shouldn't hold database locks
  const creditScore = await getCreditScore(profile);

  const result = assessRisk({
    monthlyInstallment: app.monthly_installment,
    reportedIncome: profile.monthly_income,
    verifiedIncome: profile.verified_monthly_income,
    identityCheck: profile.identity_check,
    employmentCheck: profile.employment_check,
    employmentStartDate: profile.employment_start_date,
    contractEndDate: profile.contract_end_date,
    leaseMonths: app.lease_duration_months,
    downPaymentFundsConfirmed: app.down_payment_funds_confirmed,
    creditScore,
  });
  if (!result.ok) throw new AppError(409, result.error);

  return db.transaction(async (tx) => {
    await tx
      .update(riskAssessments)
      .set({ is_latest: false })
      .where(
        and(
          eq(riskAssessments.application_id, applicationId),
          eq(riskAssessments.is_latest, true),
        ),
      );

    const [assessment] = await tx
      .insert(riskAssessments)
      .values({
        application_id: applicationId,
        ...result.values,
        config_snapshot: riskConfigSnapshot(),
        evaluated_by: evaluatedBy,
        notes,
        is_latest: true,
      })
      .returning();

    // Only moves forward from submitted; re-runs leave under_review as it is
    await tx
      .update(applications)
      .set({ application_status: "under_review" })
      .where(
        and(
          eq(applications.id, applicationId),
          eq(applications.application_status, "submitted"),
        ),
      );

    return assessment;
  });
}

// ─── Reading ──────────────────────────────────────────────────────────────────

export async function getAssessments(applicationId: string) {
  return db
    .select()
    .from(riskAssessments)
    .where(eq(riskAssessments.application_id, applicationId))
    .orderBy(desc(riskAssessments.created_at));
}

// Adds the readable label to each reason, for the admin dashboard
export const describeReasons = (reasons: string[]) =>
  reasons.map((code) => ({
    code,
    label: RISK_REASONS[code as RiskReason]?.label ?? code,
  }));

// Used by the funds check: only undecided applications can take it
export async function isEvaluable(applicationId: string) {
  const [row] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(
      and(
        eq(applications.id, applicationId),
        inArray(applications.application_status, [...EVALUABLE]),
      ),
    )
    .limit(1);
  return Boolean(row);
}
