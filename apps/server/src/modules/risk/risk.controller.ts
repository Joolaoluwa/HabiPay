import { Request, Response, NextFunction } from "express";
import { eq } from "drizzle-orm";
import { TokenPayload } from "../auth/auth.service";
import { db } from "../../config/db";
import { applications } from "../../db/schema/applications";
import { AppError } from "../../utils/appresponse";
import { EvaluateRiskInput, FundsCheckInput, RiskApplicationParams } from "./risk.types";
import { describeReasons, evaluateApplication, getAssessments, isEvaluable } from "./risk.service";

// All three routes are admin only. Tenants and landlords never see risk data

// POST /applications/:id/risk/evaluate — run the rules again, e.g. after a document is verified
export async function evaluateRisk(req: Request, res: Response, next: NextFunction) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as RiskApplicationParams;
    const { notes } = (req.body ?? {}) as EvaluateRiskInput;

    const assessment = await evaluateApplication(id, requester.id, notes);

    return res.status(201).json({
      success: true,
      data: { ...assessment, reasons: describeReasons(assessment?.reasons ?? []) },
    });
  } catch (err) {
    return next(err);
  }
}

// GET /applications/:id/risk — the latest assessment plus the full history
export async function getRisk(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = res.locals.params as RiskApplicationParams;

    const [app] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(eq(applications.id, id))
      .limit(1);
    if (!app) return next(new AppError(404, "Application not found"));

    const history = await getAssessments(id);
    const withLabels = history.map((a) => ({ ...a, reasons: describeReasons(a.reasons) }));

    return res.status(200).json({
      success: true,
      data: {
        latest: withLabels.find((a) => a.is_latest) ?? null,
        history: withLabels,
      },
    });
  } catch (err) {
    return next(err);
  }
}

// PATCH /applications/:id/risk/funds-check — record whether the bank balance
// covers the down payment, then re-evaluate so the result reflects it
export async function recordFundsCheck(req: Request, res: Response, next: NextFunction) {
  try {
    const requester = req.user as TokenPayload;
    const { id } = res.locals.params as RiskApplicationParams;
    const { confirmed, notes } = req.body as FundsCheckInput;

    if (!(await isEvaluable(id))) {
      return next(new AppError(409, "Only a submitted or under-review application can take a funds check"));
    }

    await db
      .update(applications)
      .set({ down_payment_funds_confirmed: confirmed })
      .where(eq(applications.id, id));

    const assessment = await evaluateApplication(id, requester.id, notes);

    return res.status(200).json({
      success: true,
      data: { ...assessment, reasons: describeReasons(assessment?.reasons ?? []) },
    });
  } catch (err) {
    return next(err);
  }
}
