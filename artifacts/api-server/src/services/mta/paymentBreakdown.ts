import {
  db,
  kvStoreTable,
  mtaBrokerSettingsTable,
} from "@workspace/db";
import { eq } from "drizzle-orm";

export const DEFAULT_COMMISSION_RATE_BPS = 1500;
const COMMISSION_RATE_KEY = "mta:commission_rate_bps";

export type PaymentBreakdown = {
  rateCents: number;
  copayCents: number;
  totalFareCents: number;
  commissionRateBps: number;
  commissionCents: number;
  driverPayoutCents: number;
};

export function calculatePaymentBreakdown(
  rateCents: number | null | undefined,
  copayCents: number | null | undefined,
  commissionRateBps: number | null | undefined,
): PaymentBreakdown {
  const safeRate = Math.max(0, rateCents ?? 0);
  const safeCopay = Math.max(0, copayCents ?? 0);
  const safeRateBps = Math.max(
    0,
    Math.min(10000, commissionRateBps ?? DEFAULT_COMMISSION_RATE_BPS),
  );
  const totalFareCents = safeRate + safeCopay;
  const commissionCents = Math.round((totalFareCents * safeRateBps) / 10000);

  return {
    rateCents: safeRate,
    copayCents: safeCopay,
    totalFareCents,
    commissionRateBps: safeRateBps,
    commissionCents,
    // Intentionally uses the already-rounded commission so ledger totals never drift.
    driverPayoutCents: safeRate - commissionCents,
  };
}

export async function getCommissionRateBps(): Promise<number> {
  const [row] = await db
    .select({ value: kvStoreTable.value })
    .from(kvStoreTable)
    .where(eq(kvStoreTable.key, COMMISSION_RATE_KEY))
    .limit(1);
  const value = Number(row?.value);
  return Number.isInteger(value) && value >= 0 && value <= 10000
    ? value
    : DEFAULT_COMMISSION_RATE_BPS;
}

export async function setCommissionRateBps(rateBps: number): Promise<number> {
  await db
    .insert(kvStoreTable)
    .values({ key: COMMISSION_RATE_KEY, value: String(rateBps) })
    .onConflictDoUpdate({
      target: kvStoreTable.key,
      set: { value: String(rateBps), updatedAt: new Date() },
    });
  return rateBps;
}

export async function getDefaultCopayCents(broker: string): Promise<number> {
  const [setting] = await db
    .select({ defaultCopayCents: mtaBrokerSettingsTable.defaultCopayCents })
    .from(mtaBrokerSettingsTable)
    .where(eq(mtaBrokerSettingsTable.broker, broker))
    .limit(1);
  return setting?.defaultCopayCents ?? 0;
}