import { Request, Response, NextFunction } from "express";
import { and, count, desc, eq, gt, inArray, SQL } from "drizzle-orm";
import { TokenPayload } from "../auth/auth.service";
import { db } from "../../config/db";
import { applications } from "../../db/schema/applications";
import { financing_offers } from "../../db/schema/financing-offers";
import { properties } from "../../db/schema/properties";
import { riskAssessments } from "../../db/schema/risk-assessments";
import { AppError } from "../../utils/appresponse";
import { toKobo } from "../../utils/validators";
import { pageMeta } from "../../utils/validators";
import { computeTerms } from "../applications/applications.service";
import { getTenantProfileForUser } from "../tenants/tenant.service";
import {
  ApproveApplicationInput,
  DecisionParams,
  DeclineApplicationInput,
  ListOffersQuery,
  OfferIdParams,
} from "./financing-offers.types";
import {
  closeOffer,
  expireDueOffers,
  offerExpiryFrom,
  offerTermsSnapshot,
} from "./financing-offers.service";

// ═══ Admin decision on an application ═════════════════════════════════════════

// POST /applications/:id/approve (admin)
// Reserves the property and issues a pending offer, all in one transaction
export async function approveApplication(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as DecisionParams;
    const { down_payment, notes } = req.body as ApproveApplicationInput;

    const [app] = await db
      .select()
      .from(applications)
      .where(eq(applications.id, id))
      .limit(1);
    if (!app) return next(new AppError(404, "Application not found"));

    // Only an evaluated application can be decided
    if (app.application_status !== "under_review") {
      return next(
        new AppError(
          409,
          `A ${app.application_status} application can't be approved`,
        ),
      );
    }

    const [risk] = await db
      .select({ recommendation: riskAssessments.recommendation })
      .from(riskAssessments)
      .where(
        and(
          eq(riskAssessments.application_id, id),
          eq(riskAssessments.is_latest, true),
        ),
      )
      .limit(1);
    if (!risk)
      return next(new AppError(409, "Run the risk evaluation before deciding"));

    // The admin may overrule the system, but must say why
    if (risk.recommendation === "decline" && !notes) {
      return next(
        new AppError(
          400,
          "Approving against a decline recommendation needs notes explaining why",
        ),
      );
    }

    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, app.property_id))
      .limit(1);
    if (!property) return next(new AppError(404, "Property not found"));
    if (property.status !== "available") {
      return next(
        new AppError(
          409,
          property.status === "reserved"
            ? "This property is reserved for another applicant. Try again if their offer ends"
            : `This property is ${property.status}`,
        ),
      );
    }

    // An admin can ask for more upfront, never less than the tenant offered
    const finalDown = down_payment ?? app.tenant_down_payment;
    if (toKobo(finalDown) < toKobo(app.tenant_down_payment)) {
      return next(
        new AppError(
          400,
          "The required down payment can't be lower than what the tenant offered",
        ),
      );
    }

    // Recalculated from the property now (its rent is locked while the application is active)
    const result = computeTerms(property, finalDown);
    if (!result.ok) return next(new AppError(400, result.error));
    const t = result.terms;

    const now = new Date();

    const offer = await db.transaction(async (tx) => {
      // The status check in .where() is the race guard: if two admins approve
      // two applications on one property at once, only one reserve succeeds
      const [reserved] = await tx
        .update(properties)
        .set({ status: "reserved" })
        .where(
          and(
            eq(properties.id, property.id),
            eq(properties.status, "available"),
          ),
        )
        .returning({ id: properties.id });
      if (!reserved)
        throw new AppError(
          409,
          "This property was just reserved for another applicant",
        );

      const [approved] = await tx
        .update(applications)
        .set({
          application_status: "approved",
          reviewed_at: now,
          decision_reason: notes ?? null,
        })
        .where(
          and(
            eq(applications.id, id),
            eq(applications.application_status, "under_review"),
          ),
        )
        .returning({ id: applications.id });
      if (!approved)
        throw new AppError(409, "This application was already decided");

      const [created] = await tx
        .insert(financing_offers)
        .values({
          application_id: id,
          approved_rent_amount: t.requested_rent_amount,
          approved_financing_amount: t.requested_financing_amount,
          down_payment_amount: t.tenant_down_payment,
          fee_rate: t.fee_rate,
          financing_fee: t.fee_amount,
          total_repayment_amount: t.total_repayable,
          repayment_months: t.lease_duration_months, // repayment runs over the lease (founder)
          monthly_installment: t.monthly_installment,
          terms_snapshot: offerTermsSnapshot(),
          issued_by: requester.id,
          expires_at: offerExpiryFrom(now),
        })
        .returning();
      return created;
    });

    // TODO (notifications phase): tell the tenant an offer is waiting, and when it expires
    // TODO (admin phase): write an admin_actions row

    return res.status(201).json({ success: true, data: offer });
  } catch (err) {
    return next(err);
  }
}

// POST /applications/:id/decline (admin)
export async function declineApplication(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const { id } = res.locals.params as DecisionParams;
    const { reason } = req.body as DeclineApplicationInput;

    const [declined] = await db
      .update(applications)
      .set({
        application_status: "declined",
        reviewed_at: new Date(),
        decision_reason: reason,
      })
      .where(
        and(
          eq(applications.id, id),
          inArray(applications.application_status, [
            "submitted",
            "under_review",
          ]),
        ),
      )
      .returning();

    if (!declined) {
      const [exists] = await db
        .select({ status: applications.application_status })
        .from(applications)
        .where(eq(applications.id, id))
        .limit(1);
      return next(
        exists
          ? new AppError(
              409,
              `A ${exists.status} application can't be declined`,
            )
          : new AppError(404, "Application not found"),
      );
    }

    // TODO (notifications phase): tell the tenant, with the reason

    return res.status(200).json({ success: true, data: declined });
  } catch (err) {
    return next(err);
  }
}

// ═══ Offers ═══════════════════════════════════════════════════════════════════

// Loads an offer with its application's tenant, if the caller may see it.
// Tenants: only offers on their own applications. Admins: any
async function loadVisibleOffer(requester: TokenPayload, offerId: string) {
  const [row] = await db
    .select({ offer: financing_offers, tenant_id: applications.tenant_id })
    .from(financing_offers)
    .innerJoin(
      applications,
      eq(applications.id, financing_offers.application_id),
    )
    .where(eq(financing_offers.id, offerId))
    .limit(1);
  if (!row) return null;
  if (requester.role === "admin") return row.offer;

  const tenant = await getTenantProfileForUser(requester.id);
  return tenant?.id === row.tenant_id ? row.offer : null;
}

// GET /financing-offers — tenants: their own; admins: all
export async function listOffers(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const q = res.locals.query as ListOffersQuery;

    await expireDueOffers(); // so nothing past its time is shown as pending

    const conditions: (SQL | undefined)[] = [];
    if (requester.role === "tenant") {
      const tenant = await getTenantProfileForUser(requester.id);
      if (!tenant) {
        return res.status(200).json({
          success: true,
          data: [],
          pagination: pageMeta(q.page, q.limit, 0),
        });
      }
      conditions.push(
        inArray(
          financing_offers.application_id,
          db
            .select({ id: applications.id })
            .from(applications)
            .where(eq(applications.tenant_id, tenant.id)),
        ),
      );
    }
    if (q.status) conditions.push(eq(financing_offers.offer_status, q.status));
    if (q.application_id)
      conditions.push(eq(financing_offers.application_id, q.application_id));

    const where = and(...conditions);
    const offset = (q.page - 1) * q.limit;

    const [rows, [totalRow]] = await Promise.all([
      db
        .select()
        .from(financing_offers)
        .where(where)
        .orderBy(desc(financing_offers.created_at), desc(financing_offers.id))
        .limit(q.limit)
        .offset(offset),
      db.select({ total: count() }).from(financing_offers).where(where),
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

// GET /financing-offers/:id
export async function getOfferById(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as OfferIdParams;

    await expireDueOffers();

    const offer = await loadVisibleOffer(requester, id);
    // Not found and not yours look the same, so ids can't be probed
    if (!offer) return next(new AppError(404, "Offer not found"));

    return res.status(200).json({ success: true, data: offer });
  } catch (err) {
    return next(err);
  }
}

// POST /financing-offers/:id/accept (tenant)
export async function acceptOffer(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as OfferIdParams;

    await expireDueOffers(); // an offer past its time is closed before it can be accepted

    const offer = await loadVisibleOffer(requester, id);
    if (!offer) return next(new AppError(404, "Offer not found"));

    if (offer.offer_status !== "pending") {
      return next(new AppError(409, `This offer is ${offer.offer_status}`));
    }

    const now = new Date();
    const [accepted] = await db
      .update(financing_offers)
      .set({ offer_status: "accepted", accepted_at: now, responded_at: now })
      // Status AND expiry are checked in the same statement that writes, so a
      // double click, or an offer expiring this very second, can't be accepted
      .where(
        and(
          eq(financing_offers.id, id),
          eq(financing_offers.offer_status, "pending"),
          gt(financing_offers.expires_at, now),
        ),
      )
      .returning();

    if (!accepted) {
      return next(new AppError(409, "This offer can no longer be accepted"));
    }

    // TODO (payments phase): collect the down payment, then pay the landlord and
    // generate repayment_schedules. The property stays reserved until then

    return res.status(200).json({ success: true, data: accepted });
  } catch (err) {
    return next(err);
  }
}

// POST /financing-offers/:id/reject (tenant)
export async function rejectOffer(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as OfferIdParams;

    await expireDueOffers();

    const offer = await loadVisibleOffer(requester, id);
    if (!offer) return next(new AppError(404, "Offer not found"));

    if (offer.offer_status !== "pending") {
      return next(new AppError(409, `This offer is ${offer.offer_status}`));
    }

    // Closes the offer, cancels the application and releases the property for the next applicant
    const rejected = await closeOffer(offer, "rejected");
    if (!rejected)
      return next(new AppError(409, "This offer can no longer be rejected"));

    return res.status(200).json({ success: true, data: rejected });
  } catch (err) {
    return next(err);
  }
}
