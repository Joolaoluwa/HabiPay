import { Request, Response, NextFunction } from "express";
import { and, count, desc, eq, inArray, ne, SQL } from "drizzle-orm";
import { TokenPayload } from "../auth/auth.service";
import { db } from "../../config/db";
import { applications } from "../../db/schema/applications";
import { properties } from "../../db/schema/properties";
import { tenantProfiles } from "../../db/schema/tenant-profiles";
import { AppError } from "../../utils/appresponse";
import { pageMeta } from "../../utils/validators";
import {
  canBeVerified,
  getTenantProfileForUser,
} from "../tenants/tenant.service";

import {
  UploadedDocument,
  deletePrivateFile,
  signedDocumentUrl,
  uploadPrivateFile,
} from "../../utils/cloudinary";
import { DOCUMENT_FOLDER } from "../documents/documents.service";
import {
  canViewProperty,
  getLandlordForUser,
} from "../properties/properties.service";
import {
  ApplicationIdParams,
  CreateApplicationInput,
  ListApplicationsQuery,
  UpdateApplicationInput,
} from "./applications.types";
import {
  CANCELLABLE_STATUSES,
  OPEN_STATUSES,
  computeTerms,
  forLandlord,
  missingEvidence,
} from "./applications.service";
import { evaluateApplication } from "../risk/risk.service";

// Loads an application belonging to the calling tenant, or null (caller returns 404)
async function loadOwnApplication(requester: TokenPayload, id: string) {
  const tenant = await getTenantProfileForUser(requester.id);
  if (!tenant) return null;

  const [app] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.id, id), eq(applications.tenant_id, tenant.id)))
    .limit(1);
  return app ?? null;
}

async function loadProperty(id: string) {
  const [property] = await db
    .select()
    .from(properties)
    .where(eq(properties.id, id))
    .limit(1);
  return property ?? null;
}

// ─── Create (as a draft) ──────────────────────────────────────────────────────

// POST /applications
export async function createApplication(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { property_id, down_payment, payment_plan } =
      req.body as CreateApplicationInput;

    const tenant = await getTenantProfileForUser(requester.id);
    if (!tenant) {
      return next(
        new AppError(403, "Create your tenant profile before applying"),
      );
    }

    // The same visibility rule as GET /properties/:id: available, and either on
    // the marketplace or this tenant's own referral
    const property = await loadProperty(property_id);
    if (!property || !(await canViewProperty(requester, property))) {
      return next(new AppError(404, "Property not found"));
    }

    const [open] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(
        and(
          eq(applications.tenant_id, tenant.id),
          eq(applications.property_id, property_id),
          inArray(applications.application_status, OPEN_STATUSES),
        ),
      )
      .limit(1);
    if (open) {
      return next(
        new AppError(
          409,
          "You already have an open application for this property",
        ),
      );
    }

    const result = computeTerms(property, down_payment);
    if (!result.ok) return next(new AppError(400, result.error));

    const [created] = await db
      .insert(applications)
      .values({
        tenant_id: tenant.id, // from the token, never from the body
        property_id,
        ...result.terms,
        application_status: "draft",
      })
      .returning();

    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    // Two simultaneous requests can both pass the check above; the partial unique index catches the second
    if ((err as any)?.cause?.code === "23505") {
      return next(
        new AppError(
          409,
          "You already have an open application for this property",
        ),
      );
    }
    return next(err);
  }
}

// ─── Read ─────────────────────────────────────────────────────────────────────

// GET /applications — tenants: their own. Landlords: submitted applications on
// their properties (limited view). Admins: all, with filters
export async function listApplications(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const q = res.locals.query as ListApplicationsQuery;
    const empty = () =>
      res.status(200).json({
        success: true,
        data: [],
        pagination: pageMeta(q.page, q.limit, 0),
      });

    const conditions: (SQL | undefined)[] = [];

    // ── Scope first; filters can only narrow it ──────────────────────────────
    if (requester.role === "tenant") {
      const tenant = await getTenantProfileForUser(requester.id);
      if (!tenant) return empty();
      conditions.push(eq(applications.tenant_id, tenant.id));
    } else if (requester.role === "landlord") {
      const landlord = await getLandlordForUser(requester.id);
      console.log("landlord", landlord);
      if (!landlord) return empty();
      conditions.push(
        inArray(
          applications.property_id,
          db
            .select({ id: properties.id })
            .from(properties)
            .where(eq(properties.landlord_id, landlord.id)),
        ),
      );
      // A draft is private to the tenant until it's submitted
      conditions.push(ne(applications.application_status, "draft"));
    } else if (q.tenant_id) {
      conditions.push(eq(applications.tenant_id, q.tenant_id)); // admin filter
    }

    if (q.status)
      conditions.push(eq(applications.application_status, q.status));
    if (q.property_id)
      conditions.push(eq(applications.property_id, q.property_id));

    const where = and(...conditions);
    const offset = (q.page - 1) * q.limit;

    const [rows, [totalRow]] = await Promise.all([
      db
        .select()
        .from(applications)
        .where(where)
        .orderBy(desc(applications.created_at), desc(applications.id))
        .limit(q.limit)
        .offset(offset),
      db.select({ total: count() }).from(applications).where(where),
    ]);

    return res.status(200).json({
      success: true,
      data: requester.role === "landlord" ? rows.map(forLandlord) : rows,
      pagination: pageMeta(q.page, q.limit, totalRow?.total ?? 0),
    });
  } catch (err) {
    return next(err);
  }
}

// GET /applications/:id
export async function getApplicationById(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as ApplicationIdParams;

    const [app] = await db
      .select()
      .from(applications)
      .where(eq(applications.id, id))
      .limit(1);
    if (!app) return next(new AppError(404, "Application not found"));

    if (requester.role === "admin") {
      return res.status(200).json({ success: true, data: app });
    }

    if (requester.role === "tenant") {
      const tenant = await getTenantProfileForUser(requester.id);
      if (tenant?.id === app.tenant_id) {
        return res.status(200).json({ success: true, data: app });
      }
    }

    if (requester.role === "landlord" && app.application_status !== "draft") {
      const [landlord, property] = await Promise.all([
        getLandlordForUser(requester.id),
        loadProperty(app.property_id),
      ]);
      if (landlord && property?.landlord_id === landlord.id) {
        return res.status(200).json({ success: true, data: forLandlord(app) });
      }
    }

    // Not found and not yours look the same, so ids can't be probed
    return next(new AppError(404, "Application not found"));
  } catch (err) {
    return next(err);
  }
}

// ─── Change ───────────────────────────────────────────────────────────────────

// PUT /applications/:id — change the down payment of a draft
export async function updateApplication(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as ApplicationIdParams;
    const { down_payment } = req.body as UpdateApplicationInput;

    const app = await loadOwnApplication(requester, id);
    if (!app) return next(new AppError(404, "Application not found"));

    if (app.application_status !== "draft") {
      return next(new AppError(409, "Only a draft application can be changed"));
    }

    const property = await loadProperty(app.property_id);
    if (!property) return next(new AppError(404, "Property not found"));

    // Recalculated from the property as it is now, in case the rent changed
    const result = computeTerms(property, down_payment);
    if (!result.ok) return next(new AppError(400, result.error));

    const [updated] = await db
      .update(applications)
      .set(result.terms)
      .where(eq(applications.id, id))
      .returning();

    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    return next(err);
  }
}

// POST /applications/:id/submit — the draft enters the queue
export async function submitApplication(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as ApplicationIdParams;

    const app = await loadOwnApplication(requester, id);
    if (!app) return next(new AppError(404, "Application not found"));

    if (app.application_status !== "draft") {
      return next(
        new AppError(
          409,
          `This application is already ${app.application_status}`,
        ),
      );
    }

    // ── The property must still be open to this tenant ───────────────────────
    const property = await loadProperty(app.property_id);
    if (!property || !(await canViewProperty(requester, property))) {
      return next(new AppError(409, "This property is no longer available"));
    }

    // ── The tenant must have a path to verification ──────────────────────────
    const [profile] = await db
      .select({ employment_status: tenantProfiles.employment_status })
      .from(tenantProfiles)
      .where(eq(tenantProfiles.id, app.tenant_id))
      .limit(1);
    if (!profile) return next(new AppError(404, "Tenant profile not found"));

    if (!canBeVerified(profile.employment_status)) {
      // Students and unemployed tenants will apply through a sponsor (not built yet)
      return next(
        new AppError(
          400,
          `Applications for ${profile.employment_status} tenants need a sponsor, which isn't available yet`,
        ),
      );
    }

    // ── The evidence the admin will review must be uploaded ──────────────────
    const missing = await missingEvidence(
      requester.id,
      profile.employment_status,
    );
    if (missing.length > 0) {
      return next(
        new AppError(
          400,
          `Upload these documents before submitting: ${missing.join(", ")}`,
        ),
      );
    }

    // ── Terms recalculated at submission: the rent may have changed since the draft
    const result = computeTerms(property, app.tenant_down_payment);
    if (!result.ok) {
      return next(
        new AppError(
          409,
          `The property's rent has changed. ${result.error}. Update the down payment and submit again`,
        ),
      );
    }

    const [submitted] = await db
      .update(applications)
      .set({
        ...result.terms,
        application_status: "submitted",
        submitted_at: new Date(), // sets queue priority on this property
      })
      .where(
        and(
          eq(applications.id, id),
          eq(applications.application_status, "draft"),
        ),
      )
      .returning();

    // The status check in .where() means a double click can't submit twice
    if (!submitted)
      return next(new AppError(409, "This application was already submitted"));

    // Risk runs straight away. If it fails, the submission still stands and an admin can re-run it
    try {
      await evaluateApplication(submitted.id, null);
      submitted.application_status = "under_review";
    } catch (err) {
      console.error(
        `Risk evaluation failed for application ${submitted.id}`,
        err,
      );
    }

    return res.status(200).json({ success: true, data: submitted });
  } catch (err) {
    return next(err);
  }
}

// POST /applications/:id/cancel — the tenant withdraws before a decision
export async function cancelApplication(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as ApplicationIdParams;

    const app = await loadOwnApplication(requester, id);
    if (!app) return next(new AppError(404, "Application not found"));

    if (!CANCELLABLE_STATUSES.includes(app.application_status)) {
      return next(
        new AppError(
          409,
          app.application_status === "approved"
            ? "An approved application is ended by rejecting its financing offer"
            : `This application is already ${app.application_status}`,
        ),
      );
    }

    const [cancelled] = await db
      .update(applications)
      .set({ application_status: "cancelled", cancelled_at: new Date() })
      .where(
        and(
          eq(applications.id, id),
          inArray(applications.application_status, CANCELLABLE_STATUSES),
        ),
      )
      .returning();

    if (!cancelled)
      return next(
        new AppError(409, "This application can no longer be cancelled"),
      );

    return res.status(200).json({ success: true, data: cancelled });
  } catch (err) {
    return next(err);
  }
}

// ─── Documents attached to an application ─────────────────────────────────────

// Runs before the shared document upload on POST /applications/:id/documents.
// Allows attaching while the application is open and undecided, then tells
// uploadDocument which application the file belongs to
export async function applicationUploadGuard(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as ApplicationIdParams;

    const app = await loadOwnApplication(requester, id);
    if (!app) return next(new AppError(404, "Application not found"));

    if (!CANCELLABLE_STATUSES.includes(app.application_status)) {
      return next(
        new AppError(
          409,
          `Documents can't be added to a ${app.application_status} application`,
        ),
      );
    }

    res.locals.applicationId = app.id;
    return next();
  } catch (err) {
    return next(err);
  }
}
