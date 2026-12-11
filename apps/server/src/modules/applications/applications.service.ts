import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "../../config/db";
import { FINANCING } from "../../config/financing";
import {
  applications,
  Application,
  ApplicationStatus,
  PaymentPlan,
} from "../../db/schema/applications";
import { documents, DocumentType } from "../../db/schema/documents";
import { Property } from "../../db/schema/properties";
import { EmploymentStatus } from "../../db/schema/tenant-profiles";
import { fromKobo, toKobo } from "../../utils/validators";
import { REQUIRED_EVIDENCE } from "../tenants/tenant.service";

// ─── Status groups ────────────────────────────────────────────────────────────

// Open: blocks a second application by the same tenant on the same property
// (the same list as the partial unique index in the schema)
export const OPEN_STATUSES: ApplicationStatus[] = [
  "draft",
  "submitted",
  "under_review",
  "approved",
];

// Active: the tenant has formally applied and no decision has ended it.
// Locks the property's rent and the documents attached to the application
export const ACTIVE_STATUSES: ApplicationStatus[] = [
  "submitted",
  "under_review",
  "approved",
];

// The tenant may withdraw until a decision is made
export const CANCELLABLE_STATUSES: ApplicationStatus[] = [
  "draft",
  "submitted",
  "under_review",
];

// ─── Terms ────────────────────────────────────────────────────────────────────

export type Terms = {
  requested_rent_amount: string;
  tenant_down_payment: string;
  requested_financing_amount: string;
  lease_duration_months: number;
  fee_rate: string;
  fee_amount: string;
  total_repayable: string;
  monthly_installment: string;
  payment_plan?: PaymentPlan;
};

// All amounts from the property and financing.ts. The down payment is the
// only input from the tenant. Worked example (₦1M rent, 12 months, ₦400k down):
//   rent 1,000,000 − down 400,000 = financed 600,000
//   fee 20% = 120,000 → total 720,000 → 720,000 ÷ 12 = 60,000 a month
export function computeTerms(
  property: Pick<Property, "annual_rent" | "lease_duration_months">,
  downPayment: string,
):
  | { ok: true; terms: Terms; plan: PaymentPlan }
  | { ok: false; error: string } {
  const months = property.lease_duration_months;

  // Rent for the whole lease, not just one year
  const rent = Math.round((toKobo(property.annual_rent) * months) / 12);

  const down = toKobo(downPayment);

  const minDown = Math.ceil(rent * FINANCING.MIN_DOWN_PAYMENT_RATE);
  const maxDown = Math.floor(rent * FINANCING.MAX_DOWN_PAYMENT_RATE);

  if (down > rent) {
    return {
      ok: false,
      error: `The down payment can't be more than the lease rent of ₦${fromKobo(rent)}`,
    };
  }
  if (down < minDown) {
    return {
      ok: false,
      error: `The down payment must be at least ₦${fromKobo(minDown)} (${FINANCING.MIN_DOWN_PAYMENT_RATE * 100}% of ₦${fromKobo(rent)})`,
    };
  }

  if (down === rent) {
    return {
      ok: true,
      plan: "full_payment",
      terms: {
        requested_rent_amount: fromKobo(rent),
        tenant_down_payment: fromKobo(rent),
        requested_financing_amount: fromKobo(0),
        lease_duration_months: months,
        fee_rate: (0).toFixed(4),
        fee_amount: fromKobo(0),
        total_repayable: fromKobo(0),
        monthly_installment: fromKobo(0),
        payment_plan: "full_payment",
      },
    };
  }

  if (down > maxDown) {
    return {
      ok: false,
      error: `Pay the full ₦${fromKobo(rent)} upfront, or at most ₦${fromKobo(maxDown)} (${FINANCING.MAX_DOWN_PAYMENT_RATE * 100}%) to finance the rest`,
    };
  }

  const financed = rent - down;
  const fee = Math.round(financed * FINANCING.FEE_RATE);
  const total = financed + fee;
  // Rounded up to the kobo; the repayment schedule puts the remainder on the last installment
  const installment = Math.ceil(total / months);

  return {
    ok: true,
    plan: "financed",
    terms: {
      requested_rent_amount: fromKobo(rent),
      tenant_down_payment: fromKobo(down),
      requested_financing_amount: fromKobo(financed),
      lease_duration_months: months,
      fee_rate: FINANCING.FEE_RATE.toFixed(4),
      fee_amount: fromKobo(fee),
      total_repayable: fromKobo(total),
      monthly_installment: fromKobo(installment),
      payment_plan: "financed",
    },
  };
}

// ─── Evidence before submitting ───────────────────────────────────────────────

// The documents a tenant must have uploaded (pending or verified, not rejected)
// before they can submit. The admin still reviews each one
export async function missingEvidence(
  userId: string,
  status: EmploymentStatus,
): Promise<DocumentType[]> {
  const evidence = REQUIRED_EVIDENCE[status];
  const required = new Set<DocumentType>([
    "id_card",
    ...((evidence?.employment ?? []) as DocumentType[]),
    ...((evidence?.income ?? []) as DocumentType[]),
  ]);

  const uploaded = await db
    .selectDistinct({ type: documents.document_type })
    .from(documents)
    .where(
      and(
        eq(documents.user_id, userId),
        inArray(documents.document_type, [...required]),
        ne(documents.verification_status, "rejected"),
      ),
    );

  const have = new Set(uploaded.map((d) => d.type));
  return [...required].filter((t) => !have.has(t));
}

// ─── Lookups used by other modules ────────────────────────────────────────────

export async function hasActiveApplicationOnProperty(propertyId: string) {
  const [row] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(
      and(
        eq(applications.property_id, propertyId),
        inArray(applications.application_status, ACTIVE_STATUSES),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function isApplicationActive(applicationId: string) {
  const [row] = await db
    .select({ status: applications.application_status })
    .from(applications)
    .where(eq(applications.id, applicationId))
    .limit(1);
  return row ? ACTIVE_STATUSES.includes(row.status) : false;
}

// ─── Response shape ───────────────────────────────────────────────────────────

// What a landlord sees of an application on their property: status and the
// rent, never the tenant's down payment, financing terms or risk data
export function forLandlord(app: Application) {
  return {
    id: app.id,
    property_id: app.property_id,
    application_status: app.application_status,
    requested_rent_amount: app.requested_rent_amount,
    lease_duration_months: app.lease_duration_months,
    submitted_at: app.submitted_at,
    reviewed_at: app.reviewed_at,
  };
}
