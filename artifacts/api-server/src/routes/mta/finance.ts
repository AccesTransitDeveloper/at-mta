import { Router, type IRouter } from "express";
import { and, desc, eq, gte, lt } from "drizzle-orm";
import {
  db,
  mtaBrokerSettingsTable,
  mtaCommissionsTable,
  mtaTripsTable,
} from "@workspace/db";
import {
  canEditFinance,
  getFinanceRole,
  requireFinanceEditor,
} from "../../middleware/financeAccess.js";
import {
  calculatePaymentBreakdown,
  getCommissionRateBps,
  setCommissionRateBps,
} from "../../services/mta/paymentBreakdown.js";

const router: IRouter = Router();

type BreakdownRecord = {
  tripId: number;
  brokerTripId: string;
  broker: string;
  scheduledTime: Date | null;
  createdAt: Date;
  status: string;
  rateCents: number;
  copayCents: number | null;
  totalFareCents: number;
  commissionRateBps: number | null;
  commissionCents: number | null;
  driverPayoutCents: number | null;
};

function parsePeriodDate(value: unknown, isEnd = false): Date | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  if (isEnd) date.setUTCDate(date.getUTCDate() + 1);
  return date;
}

function csvCell(value: string | number | null | undefined): string {
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function centsToCsv(cents: number | null): string {
  return cents == null ? "" : (cents / 100).toFixed(2);
}

async function listBreakdowns(
  broker?: string,
  startDate?: Date,
  endDate?: Date,
  includeFinancials = true,
): Promise<BreakdownRecord[]> {
  const conditions = [];
  if (broker) conditions.push(eq(mtaTripsTable.broker, broker));
  if (startDate) conditions.push(gte(mtaTripsTable.createdAt, startDate));
  if (endDate) conditions.push(lt(mtaTripsTable.createdAt, endDate));

  const rows = await db
    .select({ trip: mtaTripsTable, commission: mtaCommissionsTable })
    .from(mtaTripsTable)
    .leftJoin(mtaCommissionsTable, eq(mtaCommissionsTable.mtaTripId, mtaTripsTable.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(mtaTripsTable.createdAt));

  const configuredRateBps = await getCommissionRateBps();
  return Promise.all(rows.map(async ({ trip, commission }) => {
    const copayCents = trip.copayCents ?? 0;
    const breakdown = calculatePaymentBreakdown(
      trip.fareCents,
      copayCents,
      commission?.commissionRateBps ?? configuredRateBps,
    );

    return {
      tripId: trip.id,
      brokerTripId: trip.brokerTripId,
      broker: trip.broker,
      scheduledTime: trip.scheduledTime,
      createdAt: trip.createdAt,
      status: trip.status,
      rateCents: breakdown.rateCents,
      copayCents: includeFinancials ? breakdown.copayCents : null,
      totalFareCents: breakdown.totalFareCents,
      commissionRateBps: includeFinancials ? breakdown.commissionRateBps : null,
      commissionCents: includeFinancials ? breakdown.commissionCents : null,
      driverPayoutCents: includeFinancials ? breakdown.driverPayoutCents : null,
    };
  }));
}

// GET /mta/finance/settings
router.get("/mta/finance/settings", async (req, res): Promise<void> => {
  const role = getFinanceRole(req);
  res.json({
    commissionRateBps: canEditFinance(req) ? await getCommissionRateBps() : null,
    role,
    canEdit: canEditFinance(req),
  });
});

// PATCH /mta/finance/settings
router.patch(
  "/mta/finance/settings",
  requireFinanceEditor,
  async (req, res): Promise<void> => {
    const commissionRateBps = req.body?.commission_rate_bps;
    if (!Number.isInteger(commissionRateBps) || commissionRateBps < 0 || commissionRateBps > 10000) {
      res.status(400).json({ error: "commission_rate_bps must be an integer from 0 to 10000" });
      return;
    }
    res.json({ commissionRateBps: await setCommissionRateBps(commissionRateBps) });
  },
);

// GET /mta/finance/broker-settings
router.get("/mta/finance/broker-settings", requireFinanceEditor, async (_req, res): Promise<void> => {
  const settings = await db
    .select()
    .from(mtaBrokerSettingsTable)
    .orderBy(mtaBrokerSettingsTable.broker);
  res.json(settings);
});

// PATCH /mta/finance/broker-settings/:broker
router.patch(
  "/mta/finance/broker-settings/:broker",
  requireFinanceEditor,
  async (req, res): Promise<void> => {
    const broker = Array.isArray(req.params.broker) ? req.params.broker[0] : req.params.broker;
    const defaultCopayCents = req.body?.default_copay_cents;
    if (!broker || !/^[a-z0-9_-]{1,64}$/i.test(broker)) {
      res.status(400).json({ error: "Invalid broker" });
      return;
    }
    if (!Number.isInteger(defaultCopayCents) || defaultCopayCents < 0) {
      res.status(400).json({ error: "default_copay_cents must be a non-negative integer" });
      return;
    }

    const [setting] = await db
      .insert(mtaBrokerSettingsTable)
      .values({ broker: broker.toLowerCase(), defaultCopayCents })
      .onConflictDoUpdate({
        target: mtaBrokerSettingsTable.broker,
        set: { defaultCopayCents, updatedAt: new Date() },
      })
      .returning();
    res.json(setting);
  },
);

// GET /mta/finance/breakdown
router.get("/mta/finance/breakdown", async (req, res): Promise<void> => {
  const { broker, start_date: startDateRaw, end_date: endDateRaw } = req.query as Record<string, unknown>;
  const startDate = parsePeriodDate(startDateRaw);
  const endDate = parsePeriodDate(endDateRaw, true);
  if (startDate === null || endDate === null) {
    res.status(400).json({ error: "Dates must use YYYY-MM-DD format" });
    return;
  }

  const canViewFinancials = getFinanceRole(req) !== "dispatcher";
  const records = await listBreakdowns(
    typeof broker === "string" && broker ? broker : undefined,
    startDate,
    endDate,
    canViewFinancials,
  );
  const totals = records.reduce(
    (sum, row) => ({
      rateCents: sum.rateCents + row.rateCents,
      copayCents: sum.copayCents + (row.copayCents ?? 0),
      totalFareCents: sum.totalFareCents + row.totalFareCents,
      commissionCents: sum.commissionCents + (row.commissionCents ?? 0),
      driverPayoutCents: sum.driverPayoutCents + (row.driverPayoutCents ?? 0),
    }),
    { rateCents: 0, copayCents: 0, totalFareCents: 0, commissionCents: 0, driverPayoutCents: 0 },
  );

  res.json({
    records,
    totals: canViewFinancials
      ? totals
      : {
        rateCents: totals.rateCents,
        copayCents: null,
        totalFareCents: totals.totalFareCents,
        commissionCents: null,
        driverPayoutCents: null,
      },
    canViewFinancials,
    canEdit: canEditFinance(req),
  });
});

// GET /mta/finance/export — internal AT report; intentionally distinct from TLC export.
router.get(
  "/mta/finance/export",
  requireFinanceEditor,
  async (req, res): Promise<void> => {
    const { broker, start_date: startDateRaw, end_date: endDateRaw } = req.query as Record<string, unknown>;
    const startDate = parsePeriodDate(startDateRaw);
    const endDate = parsePeriodDate(endDateRaw, true);
    if (startDate === null || endDate === null) {
      res.status(400).json({ error: "Dates must use YYYY-MM-DD format" });
      return;
    }

    const records = await listBreakdowns(
      typeof broker === "string" && broker ? broker : undefined,
      startDate,
      endDate,
      true,
    );
    const header = [
      "Trip ID",
      "Broker",
      "Order Date",
      "Rate",
      "Copay",
      "Total Fare",
      "AT Commission",
      "Driver Payout",
    ];
    const rows = records.map((record) => [
      record.brokerTripId,
      record.broker,
      record.scheduledTime?.toISOString() ?? record.createdAt.toISOString(),
      centsToCsv(record.rateCents),
      centsToCsv(record.copayCents),
      centsToCsv(record.totalFareCents),
      centsToCsv(record.commissionCents),
      centsToCsv(record.driverPayoutCents),
    ].map(csvCell).join(","));
    const stamp = new Date().toISOString().slice(0, 10);
    res.set({
      "Content-Disposition": `attachment; filename="at-mta-finance-${stamp}.csv"`,
      "Content-Type": "text/csv; charset=utf-8",
    });
    res.send([header.join(","), ...rows].join("\r\n"));
  },
);

export default router;