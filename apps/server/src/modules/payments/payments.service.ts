import { randomUUID } from "crypto";
import { and, count, eq, inArray, ne } from "drizzle-orm";
import { db } from "../../config/db";
import { payments, Payment } from "../../db/schema/payments";
import {
  landlord_payouts,
  LandlordPayout,
} from "../../db/schema/landlord-payouts";
import { repayment_schedules } from "../../db/schema/repayment-schedules";
import {
  financing_offers,
  FinancingOffer,
} from "../../db/schema/financing-offers";
import { applications } from "../../db/schema/applications";
import { properties } from "../../db/schema/properties";
import { landlords, Landlord } from "../../db/schema/landlords";
import { AppError } from "../../utils/appresponse";
import { decryptField, accountContext } from "../../utils/encryption"; // adjust if your decrypt function has another name
import { fromKobo, toKobo } from "../../utils/validators";
import {
  PaystackTransfer,
  createTransferRecipient,
  verifyTransaction,
  verifyTransfer,
} from "../../utils/paystack";
import type { Tx } from "../properties/properties.service";

// ─── References ───────────────────────────────────────────────────────────────

// Our own reference for every money movement: HBP_DP_… (down payment),
// HBP_RP_… (repayment), HBP_PO_… (payout). Paystack accepts letters, digits, - and _
export const newReference = (kind: "DP" | "RP" | "PO") =>
  `HBP_${kind}_${randomUUID().replace(/-/g, "")}`;

// ─── Dates ────────────────────────────────────────────────────────────────────

// "YYYY-MM-DD" that many months after `from` (UTC). The day is clamped to the
// month's length: 31 Jan + 1 month = 28/29 Feb, never 2–3 March.
// (This is the clamped version the risk helper's addMonths warned about)
export function addMonthsClamped(from: Date, months: number): string {
  const y = from.getUTCFullYear();
  const m = from.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const d = Math.min(from.getUTCDate(), lastDay);
  return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
}

// ─── Repayment schedule ───────────────────────────────────────────────────────

// The installments for an offer, starting the month after `start` (the payout).
// Pure, so it's easy to test: every installment is the offer's monthly amount,
// except the last, which absorbs the rounding so the total is exact
export function buildSchedule(
  offer: Pick<
    FinancingOffer,
    "id" | "repayment_months" | "monthly_installment" | "total_repayment_amount"
  >,
  start: Date,
) {
  const n = offer.repayment_months;
  const total = toKobo(offer.total_repayment_amount);
  const installment = toKobo(offer.monthly_installment);

  return Array.from({ length: n }, (_, i) => {
    const number = i + 1;
    const amount = number < n ? installment : total - installment * (n - 1);
    return {
      financing_offer_id: offer.id,
      installment_number: number,
      due_date: addMonthsClamped(start, number),
      amount_due: fromKobo(amount),
    };
  });
}

// ─── Settling a tenant's payment ──────────────────────────────────────────────

async function markPayment(
  id: string,
  status: "failed",
  reason: string,
): Promise<Payment | null> {
  const [updated] = await db
    .update(payments)
    .set({ payment_status: status, failure_reason: reason })
    .where(and(eq(payments.id, id), eq(payments.payment_status, "initiated")))
    .returning();
  if (updated) return updated;
  const [current] = await db
    .select()
    .from(payments)
    .where(eq(payments.id, id))
    .limit(1);
  return current ?? null;
}

// Adds a confirmed repayment to its installment. The row is locked, so two
// repayments landing at once can't both read the old amount_paid
async function applyToInstallment(
  tx: Tx,
  scheduleId: string,
  kobo: number,
  paidAt: Date,
) {
  const [row] = await tx
    .select()
    .from(repayment_schedules)
    .where(eq(repayment_schedules.id, scheduleId))
    .for("update")
    .limit(1);
  if (!row) return;

  const paid = toKobo(row.amount_paid) + kobo;
  const owed = toKobo(row.amount_due) + toKobo(row.late_fee_amount);
  const status =
    paid >= owed ? "paid" : row.payment_status === "late" ? "late" : "partial";

  await tx
    .update(repayment_schedules)
    .set({
      amount_paid: fromKobo(paid),
      payment_status: status,
      paid_at: status === "paid" ? paidAt : undefined,
    })
    .where(eq(repayment_schedules.id, scheduleId));
}

// Called by BOTH the webhook and GET /payments/verify/:reference.
// Safe to run any number of times: only an "initiated" payment can change, and
// the change and its effects happen in one transaction
export async function settlePayment(
  reference: string,
): Promise<Payment | null> {
  const [payment] = await db
    .select()
    .from(payments)
    .where(eq(payments.provider_reference, reference))
    .limit(1);
  if (!payment) return null; // not one of ours
  if (payment.payment_status !== "initiated") return payment; // already settled

  // Never trust a webhook's payload: ask Paystack directly
  const result = await verifyTransaction(reference);

  if (result.status === "success") {
    if (
      result.amount !== toKobo(payment.amount) ||
      result.currency !== payment.currency
    ) {
      console.error(`Payment ${payment.id}: amount or currency mismatch`);
      return markPayment(
        payment.id,
        "failed",
        `Mismatch: Paystack received ${result.amount} kobo ${result.currency}`,
      );
    }

    const paidAt = result.paid_at ? new Date(result.paid_at) : new Date();

    return db.transaction(async (tx) => {
      const [settled] = await tx
        .update(payments)
        .set({ payment_status: "successful", paid_at: paidAt })
        .where(
          and(
            eq(payments.id, payment.id),
            eq(payments.payment_status, "initiated"),
          ),
        )
        .returning();

      // Settled by the other path (webhook vs verify) a moment ago: nothing to do
      if (!settled) {
        const [current] = await tx
          .select()
          .from(payments)
          .where(eq(payments.id, payment.id))
          .limit(1);
        return current ?? null;
      }

      if (settled.payment_type === "down_payment") {
        // A tenant who opened two checkouts and paid both: the money was really
        // received, so it's recorded as successful, and flagged for a refund
        const [others] = await tx
          .select({ total: count() })
          .from(payments)
          .where(
            and(
              eq(payments.application_id, settled.application_id),
              eq(payments.payment_type, "down_payment"),
              eq(payments.payment_status, "successful"),
              ne(payments.id, settled.id),
            ),
          );
        if ((others?.total ?? 0) > 0) {
          console.error(
            `Duplicate down payment ${settled.id} on application ${settled.application_id}`,
          );
          const [flagged] = await tx
            .update(payments)
            .set({ failure_reason: "Duplicate down payment: refund required" })
            .where(eq(payments.id, settled.id))
            .returning();
          return flagged ?? settled;
        }
      }

      if (
        settled.payment_type === "repayment" &&
        settled.repayment_schedule_id
      ) {
        await applyToInstallment(
          tx,
          settled.repayment_schedule_id,
          toKobo(settled.amount),
          paidAt,
        );
      }

      return settled;
    });
  }

  if (result.status === "failed" || result.status === "reversed") {
    return markPayment(
      payment.id,
      "failed",
      result.gateway_response ?? result.status,
    );
  }

  // abandoned, ongoing, pending…: the tenant hasn't finished. Leave it initiated
  return payment;
}

// ─── Landlord payouts ─────────────────────────────────────────────────────────

// Paystack's id for the landlord's account, created on the first payout and reused
export async function getRecipientCode(landlord: Landlord): Promise<string> {
  if (landlord.paystack_recipient_code) return landlord.paystack_recipient_code;
  if (!landlord.bank_code)
    throw new AppError(409, "The landlord has no bank code on record");

  const recipient = await createTransferRecipient({
    name: landlord.account_name,
    accountNumber: decryptField(
      landlord.bank_account_number,
      accountContext(landlord.user_id),
    ),
    bankCode: landlord.bank_code,
  });

  await db
    .update(landlords)
    .set({ paystack_recipient_code: recipient.recipient_code })
    .where(eq(landlords.id, landlord.id));

  return recipient.recipient_code;
}

const IN_FLIGHT = ["pending", "processing"] as const;

// Applies a transfer status from Paystack to our payout row. Used straight after
// initiating, by the webhook, and by the admin's verify. Safe to repeat
export async function applyTransferStatus(
  payout: LandlordPayout,
  status: PaystackTransfer["status"],
  reason?: string | null,
): Promise<LandlordPayout | null> {
  if (status === "success") {
    return db.transaction(async (tx) => {
      const [paid] = await tx
        .update(landlord_payouts)
        .set({ payout_status: "paid", payout_date: new Date() })
        .where(
          and(
            eq(landlord_payouts.id, payout.id),
            inArray(landlord_payouts.payout_status, [...IN_FLIGHT]),
          ),
        )
        .returning();
      if (!paid) {
        const [current] = await tx
          .select()
          .from(landlord_payouts)
          .where(eq(landlord_payouts.id, payout.id))
          .limit(1);
        return current ?? null;
      }

      // The lease starts now: the property is occupied, and repayments begin
      const [app] = await tx
        .select({ property_id: applications.property_id })
        .from(applications)
        .where(eq(applications.id, paid.application_id))
        .limit(1);
      if (app) {
        await tx
          .update(properties)
          .set({ status: "occupied" })
          .where(eq(properties.id, app.property_id));
      }

      const [offer] = await tx
        .select()
        .from(financing_offers)
        .where(
          and(
            eq(financing_offers.application_id, paid.application_id),
            eq(financing_offers.offer_status, "accepted"),
          ),
        )
        .limit(1);
      if (offer) {
        const [existing] = await tx
          .select({ total: count() })
          .from(repayment_schedules)
          .where(eq(repayment_schedules.financing_offer_id, offer.id));
        if ((existing?.total ?? 0) === 0) {
          await tx
            .insert(repayment_schedules)
            .values(buildSchedule(offer, paid.payout_date ?? new Date()));
        }
      }

      // TODO (notifications phase): tell the landlord the rent has been paid,
      // and the tenant their first installment's due date
      return paid;
    });
  }

  if (status === "failed" || status === "reversed" || status === "abandoned") {
    if (payout.payout_status === "paid") {
      // Reversed after we marked it paid: rare, needs a person
      console.error(
        `Payout ${payout.id} was ${status} after being marked paid`,
      );
      return payout;
    }
    const [failed] = await db
      .update(landlord_payouts)
      .set({
        payout_status: "failed",
        failure_reason: reason ?? `Transfer ${status}`,
      })
      .where(
        and(
          eq(landlord_payouts.id, payout.id),
          inArray(landlord_payouts.payout_status, [...IN_FLIGHT]),
        ),
      )
      .returning();
    return failed ?? payout;
  }

  // pending, otp, processing, queued: still on its way
  const [processing] = await db
    .update(landlord_payouts)
    .set({ payout_status: "processing" })
    .where(
      and(
        eq(landlord_payouts.id, payout.id),
        eq(landlord_payouts.payout_status, "pending"),
      ),
    )
    .returning();
  return processing ?? payout;
}

// Asks Paystack for the transfer's real status. Used by the webhook and the admin
export async function settlePayout(
  reference: string,
): Promise<LandlordPayout | null> {
  const [payout] = await db
    .select()
    .from(landlord_payouts)
    .where(eq(landlord_payouts.payment_reference, reference))
    .limit(1);
  if (!payout) return null;
  if (payout.payout_status === "paid" || payout.payout_status === "failed")
    return payout;

  const transfer = await verifyTransfer(reference);
  return applyTransferStatus(payout, transfer.status, transfer.reason);
}
