import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import { evaluateRiskSchema, fundsCheckSchema, riskApplicationParamSchema } from "./risk.types";
import { evaluateRisk, getRisk, recordFundsCheck } from "./risk.controller";

// Mounted at /api/v1/applications/:id/risk
// mergeParams: true lets this router read :id from the mount path
export const riskRouter = Router({ mergeParams: true });

const admin = authorize("admin");
const idParam = validate(riskApplicationParamSchema, "params");

riskRouter.get("/", authenticate, admin, idParam, getRisk);
riskRouter.post("/evaluate", authenticate, admin, idParam, validate(evaluateRiskSchema), evaluateRisk);
riskRouter.patch("/funds-check", authenticate, admin, idParam, validate(fundsCheckSchema), recordFundsCheck);
