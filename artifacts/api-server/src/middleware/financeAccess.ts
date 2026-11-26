import type { Request, Response, NextFunction } from "express";

export type FinanceRole = "administrator" | "financial_manager" | "dispatcher";

const financeRoles: readonly FinanceRole[] = [
  "administrator",
  "financial_manager",
  "dispatcher",
];

export function getFinanceRole(req: Request): FinanceRole {
  const sessionRole = req.session.role;
  return financeRoles.includes(sessionRole as FinanceRole)
    ? (sessionRole as FinanceRole)
    : "administrator";
}

export function canEditFinance(req: Request): boolean {
  const role = getFinanceRole(req);
  return role === "administrator" || role === "financial_manager";
}

export function requireFinanceEditor(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (canEditFinance(req)) {
    next();
    return;
  }
  res.status(403).json({ error: "Finance editing requires Administrator or Financial Manager access" });
}