// The daily job: run once a day by an external scheduler calling
// POST /api/v1/internal/jobs/daily (see .github/workflows/daily-jobs.yml).
// Every step is safe to run twice on the same day: state changes check the
// current status, and each message has a dedupe key.

import { and, eq, gt, inArray, lt, lte } from "drizzle-orm";
import { db } from "../../config/db";
import { FINANCING } from "../../config/financing";
import { applications } from "../../db/schema/applications";
import { financing_offers } from "../../db/schema/financing-offers";
import { properties } from "../../db/schema/properties";
import { repayment_schedules } from "../../db/schema/repayment-schedules";
import { tenantProfiles } from "../../db/schema/tenant-profiles";
import { fromKobo, toKobo } from "../../utils/validators";
import { expireDueOffers } from "../financing-offers/financing-offers.service";
import { notify } from "./notifications.service";

// "YYYY-MM-DD", `days` from `from` (UTC, like the schedule's due dates)
export function isoDay(from: Date, days = 0): string {
  return new Date(from.getTime() + days * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

// Installments with the tenant's user id, for messages
function installmentsWithTenant() {
  return db
    .select({
      id: repayment_schedules.id,
      number: repayment_schedules.installment_number,
      due_date: repayment_schedules.due_date,
      amount_due: repayment_schedules.amount_due,
      late_fee: repayment_schedules.late_fee_amount,
      amount_paid: repayment_schedules.amount_paid,
      user_id: tenantProfiles.user_id,
    })
    .from(repayment_schedules)
    .innerJoin(
      financing_offers,
      eq(financing_offers.id, repayment_schedules.financing_offer_id),
    )
    .innerJoin(
      applications,
      eq(applications.id, financing_offers.application_id),
    )
    .innerJoin(tenantProfiles, eq(tenantProfiles.id, applications.tenant_id));
}

// What's still owed on an installment, as a decimal string, for the message
const owed = (i: {
  amount_due: string;
  late_fee: string;
  amount_paid: string;
}) =>
  fromKobo(toKobo(i.amount_due) + toKobo(i.late_fee) - toKobo(i.amount_paid));

export async function runDailyJobs(now = new Date()) {
  const today = isoDay(now);
  const result = {
    offers_expired: 0,
    offer_expiring_notices: 0,
    reminders: 0,
    marked_late: 0,
  };

  // ── 1. Close offers past their time (releases the reserved property) ───────
  result.offers_expired = await expireDueOffers();

  // ── 2. Warn tenants whose offer closes within 24 hours ────────────────────
  const expiring = await db
    .select({
      id: financing_offers.id,
      expires_at: financing_offers.expires_at,
      user_id: tenantProfiles.user_id,
      property: properties.title,
    })
    .from(financing_offers)
    .innerJoin(
      applications,
      eq(applications.id, financing_offers.application_id),
    )
    .innerJoin(tenantProfiles, eq(tenantProfiles.id, applications.tenant_id))
    .innerJoin(properties, eq(properties.id, applications.property_id))
    .where(
      and(
        eq(financing_offers.offer_status, "pending"),
        gt(financing_offers.expires_at, now),
        lte(
          financing_offers.expires_at,
          new Date(now.getTime() + 24 * 60 * 60 * 1000),
        ),
      ),
    );
  for (const o of expiring) {
    await notify(
      o.user_id,
      "offer_expiring",
      { property: o.property, expires_at: o.expires_at.toISOString() },
      {
        dedupeKey: `offer_expiring:${o.id}`,
      },
    );
    result.offer_expiring_notices++;
  }

  // ── 3. Reminders before each due date (7 days and 1 day, from config) ──────
  for (const daysBefore of FINANCING.REMINDER_DAYS_BEFORE_DUE) {
    const due = await installmentsWithTenant().where(
      and(
        eq(repayment_schedules.due_date, isoDay(now, daysBefore)),
        inArray(repayment_schedules.payment_status, ["pending", "partial"]),
      ),
    );
    for (const i of due) {
      await notify(
        i.user_id,
        "repayment_reminder",
        {
          days: String(daysBefore),
          number: String(i.number),
          amount: owed(i),
          due_date: i.due_date,
        },
        { dedupeKey: `reminder:${daysBefore}:${i.id}` },
      );
      result.reminders++;
    }
  }

  // ── 4. Overdue installments become late ────────────────────────────────────
  // Late FEES are not applied yet: the founder hasn't confirmed what the 2%
  // daily rate applies to or its cap. TODO (founder): add the fee step here
  const late = await db
    .update(repayment_schedules)
    .set({ payment_status: "late" })
    .where(
      and(
        lt(repayment_schedules.due_date, today),
        inArray(repayment_schedules.payment_status, ["pending", "partial"]),
      ),
    )
    .returning({ id: repayment_schedules.id });
  result.marked_late = late.length;

  if (late.length > 0) {
    const rows = await installmentsWithTenant().where(
      inArray(
        repayment_schedules.id,
        late.map((l) => l.id),
      ),
    );
    for (const i of rows) {
      await notify(
        i.user_id,
        "installment_late",
        { number: String(i.number), amount: owed(i), due_date: i.due_date },
        { dedupeKey: `late:${i.id}` },
      );
    }
  }

  return result;
}
