import { createHmac, timingSafeEqual } from "node:crypto";

export const HISTORY_PATH = "/api/internal/driving-time/history";
export const WAYBILL_PATH = "/api/internal/driving-time/waybill";
export function syncSecret(): string {
  const key = process.env.DRIVING_TIME_SYNC_SECRET;
  if (!key || Buffer.byteLength(key) < 32) throw new Error("Driving-time sync is not configured");
  return key;
}
export function dutyProof(path: string, driverId: string, timestamp: string): string {
  return createHmac("sha256", syncSecret())
    .update(`v1\nPOST\n${path}\n${timestamp}\n${driverId}`).digest("hex");
}
export function verifyDutyProof(path: string, driverId: unknown, timestamp: unknown,
  signature: unknown, now = Date.now()): driverId is string {
  if (typeof driverId !== "string" || !/^[a-f0-9]{24}$/.test(driverId)
    || typeof timestamp !== "string" || !/^\d{13}$/.test(timestamp)
    || Math.abs(now - Number(timestamp)) > 30_000
    || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(dutyProof(path, driverId, timestamp), "hex"));
}
export function coreDutyUrl(): URL {
  const value = process.env.CORE_DRIVING_TIME_STATUS_URL;
  if (!value) throw new Error("Core driving-time URL is not configured");
  const url = new URL(value);
  if (url.protocol !== "https:" && !(process.env.NODE_ENV === "test" && url.hostname === "localhost"))
    throw new Error("Driving-time transport requires HTTPS");
  if (url.username || url.password || url.search || url.hash)
    throw new Error("Invalid driving-time URL");
  return url;
}
