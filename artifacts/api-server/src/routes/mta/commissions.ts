/**
 * Commission Routes
 * GET  /mta/commissions
 * GET  /mta/commissions/summary
 * GET  /mta/commissions/:id
 * POST /mta/commissions/:id/calculate
 */

import { Router, type IRouter } from "express";
import { eq, and, sql } from "drizzle-orm";
import { db, mtaCommissionsTable } from "@workspace/db";
import { calculateCommission } from "../../services/mta/commissionService.js";
import { requireFinanceEditor } from "../../middleware/financeAccess.js";

const router: IRouter = Router();
router.use(requireFinanceEditor);

// GET /mta/commissions/summary — must come before /:id
router.get("/mta/commissions/summary", async (req, res): Promise<void> => {
  const { broker } = req.query as { broker?: string };

  const condition = broker
    ? eq(mtaCommissionsTable.broker, broker)
    : undefined;

  const rows = await db
    .select()
    .from(mtaCommissionsTable)
    .where(condition);

  const totalTrips = rows.length;
  const totalFareCents = rows.reduce(
    (sum, r) => sum + (r.totalFareCents ?? 0),
    0,
  );
  const totalCommissionCents = rows.reduce(
    (sum, r) => sum + (r.commissionAmountCents ?? 0),
    0,
  );
  const pendingCommissionCents = rows
    .filter((r) => r.status === "pending" || r.status === "calculated")
    .reduce((sum, r) => sum + (r.commissionAmountCents ?? 0), 0);
  const paidCommissionCents = rows
    .filter((r) => r.status === "paid")
    .reduce((sum, r) => sum + (r.commissionAmountCents ?? 0), 0);

  // Group by broker
  const byBrokerMap = new Map<
    string,
    { trips: number; commissionCents: number }
  >();
  for (const row of rows) {
    const existing = byBrokerMap.get(row.broker) ?? {
      trips: 0,
      commissionCents: 0,
    };
    byBrokerMap.set(row.broker, {
      trips: existing.trips + 1,
      commissionCents:
        existing.commissionCents + (row.commissionAmountCents ?? 0),
    });
  }

  const byBroker = Array.from(byBrokerMap.entries()).map(
    ([b, stats]) => ({
      broker: b,
      trips: stats.trips,
      commissionCents: stats.commissionCents,
    }),
  );

  res.json({
    totalTrips,
    totalFareCents,
    totalCommissionCents,
    pendingCommissionCents,
    paidCommissionCents,
    byBroker,
  });
});

// GET /mta/commissions
router.get("/mta/commissions", async (req, res): Promise<void> => {
  const {
    status,
    broker,
    limit = "50",
    offset = "0",
  } = req.query as Record<string, string>;

  const conditions = [];
  if (status)
    conditions.push(eq(mtaCommissionsTable.status, status as never));
  if (broker) conditions.push(eq(mtaCommissionsTable.broker, broker));

  const commissions = await db
    .select()
    .from(mtaCommissionsTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .limit(parseInt(limit, 10))
    .offset(parseInt(offset, 10))
    .orderBy(mtaCommissionsTable.createdAt);

  res.json(commissions);
});

// GET /mta/commissions/:id
router.get("/mta/commissions/:id", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid commission id" });
    return;
  }

  const [commission] = await db
    .select()
    .from(mtaCommissionsTable)
    .where(eq(mtaCommissionsTable.id, id));

  if (!commission) {
    res.status(404).json({ error: "Commission record not found" });
    return;
  }

  res.json(commission);
});

// POST /mta/commissions/:id/calculate
router.post(
  "/mta/commissions/:id/calculate",
  async (req, res): Promise<void> => {
    const raw = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const id = parseInt(raw, 10);
    if (isNaN(id)) {
      res.status(400).json({ error: "Invalid commission id" });
      return;
    }

    try {
      await calculateCommission(id);
    } catch {
      res.status(404).json({ error: "Commission record not found" });
      return;
    }

    const [updated] = await db
      .select()
      .from(mtaCommissionsTable)
      .where(eq(mtaCommissionsTable.id, id));

    req.log.info(
      { commissionId: id },
      "MTA commissions: commission calculated",
    );

    res.json(updated);
  },
);

export default router;
