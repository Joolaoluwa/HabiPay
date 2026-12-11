import { Request, Response, NextFunction } from "express";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  lt,
  sql,
  SQL,
} from "drizzle-orm";
import { TokenPayload } from "../auth/auth.service";
import { db } from "../../config/db";
import { admin_actions } from "../../db/schema/admin-actions";
import { applications } from "../../db/schema/applications";
import { documents } from "../../db/schema/documents";
import { financing_offers } from "../../db/schema/financing-offers";
import { landlord_payouts } from "../../db/schema/landlord-payouts";
import { landlordReferrals } from "../../db/schema/landlord-referral";
import { payments } from "../../db/schema/payments";
import { properties } from "../../db/schema/properties";
import { repayment_schedules } from "../../db/schema/repayment-schedules";
import { riskAssessments } from "../../db/schema/risk-assessments";
import { tenantProfiles } from "../../db/schema/tenant-profiles";
import { users } from "../../db/schema/users";
import { AppError } from "../../utils/appresponse";
import { pageMeta } from "../../utils/validators";
import {
  AdminIdParams,
  FlagApplicationInput,
  ListActionsQuery,
  QueueQuery,
  UserStatusInput,
} from "./admin.types";
import { logAdminAction } from "./admin.service";

const total = async (q: Promise<{ total: number }[]>) =>
  (await q)[0]?.total ?? 0;

// GET /admin/dashboard — what needs attention, in one call
export async function getDashboard(
  _req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const today = new Date().toISOString().slice(0, 10);

    const [
      byStatus,
      documentsAwaitingReview,
      tenantsAwaitingVerification,
      openReferrals,
      offersPending,
      payoutsInFlight,
      payoutsFailed,
      installmentsOverdue,
      paymentsNeedingRefund,
      propertiesAwaitingInspection,
    ] = await Promise.all([
      db
        .select({ status: applications.application_status, total: count() })
        .from(applications)
        .groupBy(applications.application_status),
      total(
        db
          .select({ total: count() })
          .from(documents)
          .where(eq(documents.verification_status, "pending")),
      ),
      total(
        db
          .select({ total: count() })
          .from(tenantProfiles)
          .where(eq(tenantProfiles.verification_status, "pending")),
      ),
      total(
        db
          .select({ total: count() })
          .from(landlordReferrals)
          .where(inArray(landlordReferrals.status, ["submitted", "contacted"])),
      ),
      total(
        db
          .select({ total: count() })
          .from(financing_offers)
          .where(eq(financing_offers.offer_status, "pending")),
      ),
      total(
        db
          .select({ total: count() })
          .from(landlord_payouts)
          .where(
            inArray(landlord_payouts.payout_status, ["pending", "processing"]),
          ),
      ),
      total(
        db
          .select({ total: count() })
          .from(landlord_payouts)
          .where(eq(landlord_payouts.payout_status, "failed")),
      ),
      total(
        db
          .select({ total: count() })
          .from(repayment_schedules)
          .where(
            and(
              lt(repayment_schedules.due_date, today),
              inArray(repayment_schedules.payment_status, [
                "pending",
                "partial",
                "late",
              ]),
            ),
          ),
      ),
      total(
        db
          .select({ total: count() })
          .from(payments)
          .where(
            and(
              eq(payments.payment_status, "successful"),
              sql`${payments.failure_reason} like 'Duplicate%'`,
            ),
          ),
      ),
      total(
        db
          .select({ total: count() })
          .from(properties)
          .where(eq(properties.verification_status, "unverified")),
      ),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        applications_by_status: Object.fromEntries(
          byStatus.map((r) => [r.status, r.total]),
        ),
        documents_awaiting_review: documentsAwaitingReview,
        tenants_awaiting_verification: tenantsAwaitingVerification,
        open_referrals: openReferrals,
        offers_pending: offersPending,
        payouts_in_flight: payoutsInFlight,
        payouts_failed: payoutsFailed,
        installments_overdue: installmentsOverdue,
        payments_needing_refund: paymentsNeedingRefund,
        properties_awaiting_inspection: propertiesAwaitingInspection,
      },
    });
  } catch (err) {
    return next(err);
  }
}

// GET /admin/queue — applications waiting for a decision, oldest first, with
// their latest risk result and whether anyone flagged them
export async function getQueue(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const q = res.locals.query as QueueQuery;
    const where = eq(applications.application_status, "under_review");

    const [rows, [totalRow]] = await Promise.all([
      db
        .select({
          id: applications.id,
          payment_plan: applications.payment_plan,
          submitted_at: applications.submitted_at,
          requested_rent_amount: applications.requested_rent_amount,
          monthly_installment: applications.monthly_installment,
          property_id: applications.property_id,
          property_title: properties.title,
          risk_level: riskAssessments.risk_level,
          recommendation: riskAssessments.recommendation,
          affordability_ratio: riskAssessments.affordability_ratio,
          risk_reasons: riskAssessments.reasons,
          flagged: sql<boolean>`exists (
            select 1 from ${admin_actions}
            where ${admin_actions.application_id} = ${applications.id}
              and ${admin_actions.action_type} = 'flag'
          )`,
        })
        .from(applications)
        .innerJoin(properties, eq(properties.id, applications.property_id))
        .leftJoin(
          riskAssessments,
          and(
            eq(riskAssessments.application_id, applications.id),
            eq(riskAssessments.is_latest, true),
          ),
        )
        .where(where)
        // First come, first served: submitted_at is the queue order
        .orderBy(asc(applications.submitted_at), asc(applications.id))
        .limit(q.limit)
        .offset((q.page - 1) * q.limit),
      db.select({ total: count() }).from(applications).where(where),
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

// POST /admin/applications/:id/flag — a note for other admins; changes no status
export async function flagApplication(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as AdminIdParams;
    const { reason } = req.body as FlagApplicationInput;

    const [app] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(eq(applications.id, id))
      .limit(1);
    if (!app) return next(new AppError(404, "Application not found"));

    const entry = await logAdminAction(db, {
      adminUserId: requester.id,
      actionType: "flag",
      targetType: "application",
      targetId: app.id,
      applicationId: app.id,
      reason,
    });

    return res.status(201).json({ success: true, data: entry });
  } catch (err) {
    return next(err);
  }
}

// GET /admin/actions — the audit log
export async function listAdminActions(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const q = res.locals.query as ListActionsQuery;

    const conditions: (SQL | undefined)[] = [];
    if (q.target_type)
      conditions.push(eq(admin_actions.target_type, q.target_type));
    if (q.target_id) conditions.push(eq(admin_actions.target_id, q.target_id));
    if (q.action_type)
      conditions.push(eq(admin_actions.action_type, q.action_type));
    if (q.admin_user_id)
      conditions.push(eq(admin_actions.admin_user_id, q.admin_user_id));
    if (q.application_id)
      conditions.push(eq(admin_actions.application_id, q.application_id));
    // "to" is inclusive: everything before the start of the following day
    if (q.from)
      conditions.push(
        gte(admin_actions.created_at, new Date(`${q.from}T00:00:00Z`)),
      );
    if (q.to) {
      const dayAfter = new Date(`${q.to}T00:00:00Z`);
      dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
      conditions.push(lt(admin_actions.created_at, dayAfter));
    }

    const where = and(...conditions);
    const [rows, [totalRow]] = await Promise.all([
      db
        .select({ action: admin_actions, admin_name: users.full_name })
        .from(admin_actions)
        .leftJoin(users, eq(users.id, admin_actions.admin_user_id))
        .where(where)
        .orderBy(desc(admin_actions.created_at), desc(admin_actions.id))
        .limit(q.limit)
        .offset((q.page - 1) * q.limit),
      db.select({ total: count() }).from(admin_actions).where(where),
    ]);

    return res.status(200).json({
      success: true,
      data: rows.map((r) => ({ ...r.action, admin_name: r.admin_name })),
      pagination: pageMeta(q.page, q.limit, totalRow?.total ?? 0),
    });
  } catch (err) {
    return next(err);
  }
}

// PATCH /admin/users/:id/status — suspend or reactivate an account
export async function updateUserStatus(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as AdminIdParams;
    const { status, reason } = req.body as UserStatusInput;

    if (id === requester.id)
      return next(
        new AppError(400, "You can't change your own account status"),
      );

    const [user] = await db
      .select({ id: users.id, role: users.role, status: users.status })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!user) return next(new AppError(404, "User not found"));

    // Admin accounts are managed outside the app, so one admin can't lock out another
    if (user.role === "admin")
      return next(new AppError(403, "Admin accounts can't be changed here"));
    if (user.status === status)
      return next(new AppError(409, `This account is already ${status}`));

    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({ status })
        .where(eq(users.id, id))
        .returning({ id: users.id, status: users.status });

      await logAdminAction(tx, {
        adminUserId: requester.id,
        actionType: status === "suspended" ? "suspend" : "reactivate",
        targetType: "user",
        targetId: id,
        reason,
        details: { status: [user.status, status] },
      });
      return row;
    });

    // A suspended user can't log in (login already checks status). Their current
    // access token stays valid until it expires, unless authenticate also checks
    // status. TODO (auth): also revoke their refresh tokens here

    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    return next(err);
  }
}
