// Every financing number the founder (or a finance expert) may change.
// Changing a value here affects NEW applications only: each application stores
// the terms it was calculated with.
//
// Still to confirm with the founder:
//  - MIN_DOWN_PAYMENT_RATE: risk procedure says 20–30%, founder's answers said 40%
//  - FEE_RATE: is 20% flat for the whole lease, whatever its length?
//  - LATE_FEE_*: 2% of what (the overdue installment?), simple or compounding, and the cap
//  - MAX_DOWN_PAYMENT_RATE: 90% is a placeholder ceiling

export const FINANCING = {
  // ── Down payment (share of the lease rent, paid upfront from savings) ──────
  MIN_DOWN_PAYMENT_RATE: 0.2,
  MAX_DOWN_PAYMENT_RATE: 0.9, // above this, the financed amount is too small to be worth an offer

  // ── HabiPay's fee (flat, on the financed amount) ──────────────────────────
  FEE_RATE: 0.2,

  // ── Affordability (monthly installment ÷ verified monthly income) ─────────
  LOW_RISK_MAX_RATIO: 0.35, // up to here: low risk
  MEDIUM_RISK_MAX_RATIO: 0.4, // up to here: medium risk (manual review); above: high risk

  // ── Employment stability ──────────────────────────────────────────────────
  MIN_MONTHS_AT_EMPLOYER: 6, // under this: manual review
  // ── Credit bureau (once integrated) ───────────────────────────────────────
  // A score below this raises the level to at least medium. 580 = "Good" on the 0–850 scale
  CREDIT_SCORE_REVIEW_BELOW: 580,

  // Valid offer
  OFFER_VALIDITY_DAYS: 7,
  // ── Repayment monitoring (payments phase) ─────────────────────────────────
  LATE_FEE_DAILY_RATE: 0.02,
  REMINDER_DAYS_BEFORE_DUE: [7, 1],
} as const;

// The thresholds a risk assessment depends on, stored with each assessment
export const riskConfigSnapshot = () => ({
  LOW_RISK_MAX_RATIO: FINANCING.LOW_RISK_MAX_RATIO,
  MEDIUM_RISK_MAX_RATIO: FINANCING.MEDIUM_RISK_MAX_RATIO,
  MIN_MONTHS_AT_EMPLOYER: FINANCING.MIN_MONTHS_AT_EMPLOYER,
  CREDIT_SCORE_REVIEW_BELOW: FINANCING.CREDIT_SCORE_REVIEW_BELOW,
});
