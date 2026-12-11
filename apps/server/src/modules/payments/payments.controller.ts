import { Request, Response, NextFunction } from "express";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  SQL,
  isNotNull,
  gt,
} from "drizzle-orm";
import { TokenPayload } from "../auth/auth.service";
import { db } from "../../config/db";
import { payments } from "../../db/schema/payments";
import { landlord_payouts } from "../../db/schema/landlord-payouts";
import { repayment_schedules } from "../../db/schema/repayment-schedules";
import { financing_offers } from "../../db/schema/financing-offers";
import { applications } from "../../db/schema/applications";
import { properties } from "../../db/schema/properties";
import { landlords } from "../../db/schema/landlords";
import { users } from "../../db/schema/users";
import { AppError } from "../../utils/appresponse";
import { fromKobo, toKobo } from "../../utils/validators";
import { pageMeta } from "../../utils/validators";
import {
  PaystackError,
  PaystackTransfer,
  initializeCheckout,
  initiateTransfer,
  verifyPaystackSignature,
} from "../../utils/paystack";
import { getTenantProfileForUser } from "../tenants/tenant.service";
import { getLandlordForUser } from "../properties/properties.service";
import {
  DownPaymentInput,
  ListPaymentsQuery,
  ListPayoutsQuery,
  ListSchedulesQuery,
  PaymentIdParams,
  PayoutIdParams,
  PayoutInput,
  ReferenceParams,
  RepaymentInput,
  ScheduleIdParams,
} from "./payments.types";
import {
  applyTransferStatus,
  getRecipientCode,
  newReference,
  settlePayment,
  settlePayout,
} from "./payments.service";

// The tenant's email for Paystack's receipt
async function emailFor(userId: string) {
  const [user] = await db
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) throw new AppError(404, "User not found");
  return user.email;
}

// Creates the payment row FIRST, then asks Paystack for a checkout. If Paystack
// refuses, the row is marked failed, so every attempt is on record
async function startCheckout(input: {
  userId: string;
  applicationId: string;
  type: "down_payment" | "repayment";
  amount: string;
  scheduleId?: string;
}) {
  const reference = newReference(input.type === "down_payment" ? "DP" : "RP");

  const [payment] = await db
    .insert(payments)
    .values({
      user_id: input.userId,
      application_id: input.applicationId,
      repayment_schedule_id: input.scheduleId,
      payment_type: input.type,
      amount: input.amount,
      payment_provider: "paystack",
      provider_reference: reference,
    })
    .returning();
  if (!payment) throw new AppError(500, "Could not start the payment");

  try {
    const checkout = await initializeCheckout({
      email: await emailFor(input.userId),
      amountKobo: toKobo(input.amount),
      reference,
      metadata: {
        payment_id: payment.id,
        payment_type: input.type,
        application_id: input.applicationId,
      },
    });
    await db
      .update(payments)
      .set({ authorization_url: checkout.authorization_url })
      .where(eq(payments.id, payment.id));
    return {
      payment_id: payment.id,
      reference,
      amount: payment.amount,
      authorization_url: checkout.authorization_url,
    };
  } catch (err) {
    await db
      .update(payments)
      .set({
        payment_status: "failed",
        failure_reason: err instanceof Error ? err.message : "Checkout failed",
      })
      .where(eq(payments.id, payment.id));
    throw err;
  }
}

// ═══ Tenant payments ══════════════════════════════════════════════════════════

// POST /payments/down-payment (tenant)
export async function startDownPayment(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { offer_id } = req.body as DownPaymentInput;

    const tenant = await getTenantProfileForUser(requester.id);
    const [row] = await db
      .select({ offer: financing_offers, tenant_id: applications.tenant_id })
      .from(financing_offers)
      .innerJoin(
        applications,
        eq(applications.id, financing_offers.application_id),
      )
      .where(eq(financing_offers.id, offer_id))
      .limit(1);

    if (!row || !tenant || row.tenant_id !== tenant.id)
      return next(new AppError(404, "Offer not found"));
    if (row.offer.offer_status !== "accepted") {
      return next(
        new AppError(409, "Accept the offer before paying the down payment"),
      );
    }
    const REUSE_WINDOW_MS = 30 * 60 * 1000;

    const [open] = await db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.application_id, row.offer.application_id),
          eq(payments.payment_status, "initiated"),
          eq(payments.amount, row.offer.down_payment_amount),
          isNotNull(payments.authorization_url),
          gt(payments.created_at, new Date(Date.now() - REUSE_WINDOW_MS)),
        ),
      )
      .orderBy(desc(payments.created_at))
      .limit(1);

    if (open) {
      // Ask Paystack first: they may have just paid it and the webhook hasn't landed yet
      const current = await settlePayment(open.provider_reference);
      if (current?.payment_status === "successful") {
        return next(
          new AppError(409, "The upfront payment has already been made"),
        );
      }
      if (current?.payment_status === "initiated") {
        return res.status(200).json({
          success: true,
          data: {
            payment_id: open.id,
            reference: open.provider_reference,
            amount: open.amount,
            authorization_url: open.authorization_url,
          },
        });
      }
      // Paystack says it failed: fall through and start a new one
    }

    const [paid] = await db
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.application_id, row.offer.application_id),
          eq(payments.payment_type, "down_payment"),
          eq(payments.payment_status, "successful"),
        ),
      )
      .limit(1);
    if (paid)
      return next(new AppError(409, "The down payment has already been paid"));

    const checkout = await startCheckout({
      userId: requester.id,
      applicationId: row.offer.application_id,
      type: "down_payment",
      amount: row.offer.down_payment_amount, // from the offer, never the client
    });

    return res.status(201).json({ success: true, data: checkout });
  } catch (err) {
    return next(err);
  }
}

// POST /payments/repayments/:scheduleId (tenant)
export async function startRepayment(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { scheduleId } = res.locals.params as ScheduleIdParams;
    const { amount } = req.body as RepaymentInput;

    const tenant = await getTenantProfileForUser(requester.id);
    const [row] = await db
      .select({
        installment: repayment_schedules,
        application_id: applications.id,
        tenant_id: applications.tenant_id,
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
      .where(eq(repayment_schedules.id, scheduleId))
      .limit(1);

    if (!row || !tenant || row.tenant_id !== tenant.id)
      return next(new AppError(404, "Installment not found"));

    const i = row.installment;
    if (i.payment_status === "paid")
      return next(new AppError(409, "This installment is already paid"));

    // What's left on this installment, late fee included
    const owed =
      toKobo(i.amount_due) + toKobo(i.late_fee_amount) - toKobo(i.amount_paid);
    const toPay = amount ? toKobo(amount) : owed;
    if (toPay > owed) {
      return next(
        new AppError(400, `You owe ₦${fromKobo(owed)} on this installment`),
      );
    }

    const checkout = await startCheckout({
      userId: requester.id,
      applicationId: row.application_id,
      type: "repayment",
      amount: fromKobo(toPay),
      scheduleId: i.id,
    });

    return res.status(201).json({ success: true, data: checkout });
  } catch (err) {
    return next(err);
  }
}

// GET /payments/verify/:reference (the payer or an admin)
// The frontend calls this when Paystack redirects back after checkout
export async function verifyPayment(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { reference } = res.locals.params as ReferenceParams;

    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.provider_reference, reference))
      .limit(1);
    if (
      !payment ||
      (requester.role !== "admin" && payment.user_id !== requester.id)
    ) {
      return next(new AppError(404, "Payment not found"));
    }

    const settled = await settlePayment(reference);
    return res.status(200).json({ success: true, data: settled });
  } catch (err) {
    return next(err);
  }
}

// ═══ Webhook ══════════════════════════════════════════════════════════════════

// POST /api/v1/payments/webhook/paystack, registered in app.ts BEFORE
// express.json(), with express.raw(), so req.body is the exact bytes Paystack signed
export async function paystackWebhook(req: Request, res: Response) {
  const raw = req.body as unknown;
  if (!Buffer.isBuffer(raw) || !verifyPaystackSignature(raw, req.headers)) {
    return res
      .status(401)
      .json({ success: false, message: "Invalid signature", data: null });
  }

  let event: { event?: string; data?: { reference?: string } };
  try {
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    return res
      .status(400)
      .json({ success: false, message: "Invalid payload", data: null });
  }

  try {
    const reference = event.data?.reference;
    // The payload only tells us WHICH payment to check; settling asks Paystack itself
    if (reference && event.event === "charge.success")
      await settlePayment(reference);
    if (reference && event.event?.startsWith("transfer."))
      await settlePayout(reference);
    // Every other event: acknowledged and ignored
    return res.status(200).json({ received: true });
  } catch (err) {
    // A 500 makes Paystack retry later; settling is safe to repeat
    console.error(
      "Paystack webhook processing failed",
      err instanceof Error ? err.message : err,
    );
    return res
      .status(500)
      .json({ success: false, message: "Processing failed", data: null });
  }
}

// ═══ Landlord payouts (admin) ═════════════════════════════════════════════════

// POST /payments/payouts (admin): pays the landlord the full lease rent
export async function createPayout(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { application_id } = req.body as PayoutInput;

    // ── Every precondition before any money moves ────────────────────────────
    const [app] = await db
      .select()
      .from(applications)
      .where(eq(applications.id, application_id))
      .limit(1);
    if (!app) return next(new AppError(404, "Application not found"));
    if (app.application_status !== "approved") {
      return next(
        new AppError(
          409,
          `A ${app.application_status} application can't be paid out`,
        ),
      );
    }

    const [offer] = await db
      .select()
      .from(financing_offers)
      .where(
        and(
          eq(financing_offers.application_id, app.id),
          eq(financing_offers.offer_status, "accepted"),
        ),
      )
      .limit(1);
    if (!offer)
      return next(new AppError(409, "The tenant hasn't accepted an offer"));

    const [downPaid] = await db
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.application_id, app.id),
          eq(payments.payment_type, "down_payment"),
          eq(payments.payment_status, "successful"),
        ),
      )
      .limit(1);
    if (!downPaid)
      return next(
        new AppError(409, "The tenant hasn't paid the down payment yet"),
      );

    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, app.property_id))
      .limit(1);
    const [landlord] = property
      ? await db
          .select()
          .from(landlords)
          .where(eq(landlords.id, property.landlord_id))
          .limit(1)
      : [];
    if (!landlord) return next(new AppError(404, "Landlord not found"));
    if (landlord.verification_status !== "verified") {
      return next(
        new AppError(409, "The landlord's bank details aren't verified"),
      );
    }

    const recipient = await getRecipientCode(landlord);

    // ── Record first: the unique index stops a second payout, even from a double click
    const reference = newReference("PO");
    let payout;
    try {
      [payout] = await db
        .insert(landlord_payouts)
        .values({
          application_id: app.id,
          payout_amount: offer.approved_rent_amount, // the full lease rent
          payment_reference: reference,
          initiated_by: requester.id,
        })
        .returning();
    } catch (err) {
      if ((err as any)?.cause?.code === "23505") {
        return next(
          new AppError(
            409,
            "A payout for this application is already in progress or paid",
          ),
        );
      }
      throw err;
    }
    if (!payout) return next(new AppError(500, "Could not record the payout"));

    // ── Then send it ─────────────────────────────────────────────────────────
    let transfer: PaystackTransfer;
    try {
      transfer = await initiateTransfer({
        amountKobo: toKobo(offer.approved_rent_amount),
        recipient,
        reference,
        reason: `HabiPay rent payment`,
      });
    } catch (err) {
      if (err instanceof PaystackError && err.definitive) {
        // Paystack refused (e.g. insufficient balance): nothing was sent
        const failed = await applyTransferStatus(payout, "failed", err.message);
        return res
          .status(400)
          .json({ success: false, message: err.message, data: failed });
      }
      // No clear answer: the transfer may or may not have gone. Never retry blind.
      // The webhook will settle it, or an admin can check with the verify route
      return res.status(202).json({
        success: true,
        message:
          "Payout sent but not yet confirmed. Check it with POST /payments/payouts/:id/verify",
        data: payout,
      });
    }

    const updated = await applyTransferStatus(
      payout,
      transfer.status,
      transfer.reason,
    );
    return res.status(201).json({ success: true, data: updated });
  } catch (err) {
    return next(err);
  }
}

// POST /payments/payouts/:id/verify (admin): asks Paystack for the transfer's status
export async function verifyPayout(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const { id } = res.locals.params as PayoutIdParams;
    const [payout] = await db
      .select()
      .from(landlord_payouts)
      .where(eq(landlord_payouts.id, id))
      .limit(1);
    if (!payout || !payout.payment_reference)
      return next(new AppError(404, "Payout not found"));

    const settled = await settlePayout(payout.payment_reference);
    return res.status(200).json({ success: true, data: settled });
  } catch (err) {
    return next(err);
  }
}

// ═══ Reading ══════════════════════════════════════════════════════════════════

// GET /payments — tenants: their own; admins: all
export async function listPayments(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const q = res.locals.query as ListPaymentsQuery;

    const conditions: (SQL | undefined)[] = [];
    if (requester.role !== "admin")
      conditions.push(eq(payments.user_id, requester.id));
    if (q.payment_type)
      conditions.push(eq(payments.payment_type, q.payment_type));
    if (q.payment_status)
      conditions.push(eq(payments.payment_status, q.payment_status));
    if (q.application_id)
      conditions.push(eq(payments.application_id, q.application_id));

    const where = and(...conditions);
    const [rows, [totalRow]] = await Promise.all([
      db
        .select()
        .from(payments)
        .where(where)
        .orderBy(desc(payments.created_at), desc(payments.id))
        .limit(q.limit)
        .offset((q.page - 1) * q.limit),
      db.select({ total: count() }).from(payments).where(where),
    ]);

    return res.status(200).json({
      success: true,
      data: rows,
      pagination: pageMeta(q.page, q.limit, totalRow?.total ?? 0),
    });
  } catch (err) {
    return next(err);
  }
}

// GET /payments/:id
export async function getPaymentById(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as PaymentIdParams;

    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, id))
      .limit(1);
    if (
      !payment ||
      (requester.role !== "admin" && payment.user_id !== requester.id)
    ) {
      return next(new AppError(404, "Payment not found"));
    }
    return res.status(200).json({ success: true, data: payment });
  } catch (err) {
    return next(err);
  }
}

// GET /payments/payouts — landlords: payouts on their properties; admins: all
export async function listPayouts(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const q = res.locals.query as ListPayoutsQuery;

    const conditions: (SQL | undefined)[] = [];
    if (requester.role === "landlord") {
      const landlord = await getLandlordForUser(requester.id);
      if (!landlord) {
        return res.status(200).json({
          success: true,
          data: [],
          pagination: pageMeta(q.page, q.limit, 0),
        });
      }
      conditions.push(
        inArray(
          landlord_payouts.application_id,
          db
            .select({ id: applications.id })
            .from(applications)
            .innerJoin(properties, eq(properties.id, applications.property_id))
            .where(eq(properties.landlord_id, landlord.id)),
        ),
      );
    }
    if (q.payout_status)
      conditions.push(eq(landlord_payouts.payout_status, q.payout_status));
    if (q.application_id)
      conditions.push(eq(landlord_payouts.application_id, q.application_id));

    const where = and(...conditions);
    const [rows, [totalRow]] = await Promise.all([
      db
        .select()
        .from(landlord_payouts)
        .where(where)
        .orderBy(desc(landlord_payouts.created_at), desc(landlord_payouts.id))
        .limit(q.limit)
        .offset((q.page - 1) * q.limit),
      db.select({ total: count() }).from(landlord_payouts).where(where),
    ]);

    // Landlords don't see why a transfer failed or which admin sent it
    const data =
      requester.role === "landlord"
        ? rows.map(({ failure_reason: _f, initiated_by: _i, ...rest }) => rest)
        : rows;

    return res.status(200).json({
      success: true,
      data,
      pagination: pageMeta(q.page, q.limit, totalRow?.total ?? 0),
    });
  } catch (err) {
    return next(err);
  }
}

// GET /payments/schedules — tenants: their installments; admins: any (filter by offer)
export async function listSchedules(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const q = res.locals.query as ListSchedulesQuery;

    const conditions: (SQL | undefined)[] = [];
    if (requester.role === "tenant") {
      const tenant = await getTenantProfileForUser(requester.id);
      if (!tenant) return res.status(200).json({ success: true, data: [] });
      conditions.push(eq(applications.tenant_id, tenant.id));
    }
    if (q.offer_id)
      conditions.push(eq(repayment_schedules.financing_offer_id, q.offer_id));

    const rows = await db
      .select({ installment: repayment_schedules })
      .from(repayment_schedules)
      .innerJoin(
        financing_offers,
        eq(financing_offers.id, repayment_schedules.financing_offer_id),
      )
      .innerJoin(
        applications,
        eq(applications.id, financing_offers.application_id),
      )
      .where(and(...conditions))
      .orderBy(
        asc(repayment_schedules.financing_offer_id),
        asc(repayment_schedules.installment_number),
      );

    return res
      .status(200)
      .json({ success: true, data: rows.map((r) => r.installment) });
  } catch (err) {
    return next(err);
  }
}
