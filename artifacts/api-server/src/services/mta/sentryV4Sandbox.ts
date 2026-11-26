import {
  GetSentryV4FleetLocationsResponse,
  GetSentryV4WorkShiftsResponse,
  type SentryV4VehicleLocation as ApiVehicleLocation,
  type SentryV4WorkShift as ApiWorkShift,
} from "@workspace/api-zod";

// Orval models date-time fields as Date; persisted JSON and the provider wire
// contract use strings. Derive the wire types without duplicating the contract.
type JsonWire<T> = T extends Date ? string : T extends (infer Item)[] ? JsonWire<Item>[]
  : T extends object ? { [Key in keyof T]: JsonWire<T[Key]> } : T;
type SentryV4VehicleLocation = JsonWire<ApiVehicleLocation>;
type SentryV4WorkShift = JsonWire<ApiWorkShift>;
/** Intentionally cannot name or write to the live dispatch tables. */
export interface SentryV4SandboxStore {
  get(key: string): Promise<unknown | null>;
  put(key: string, value: unknown, revision?: string): Promise<void>;
}

export const SANDBOX_FLEET_KEY = "fixture:fleet";
export const SANDBOX_SHIFTS_KEY = "fixture:shifts";
export const SANDBOX_BINDINGS_KEY = "fixture:bindings";
interface SandboxBinding {
  driver_id: number;
  vehicle_id: number;
  license_plate_number: string;
}

export function validSentryTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [, year, month, day, hour, minute, second] = match;
  const daysInMonth = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  return Number(month) >= 1 && Number(month) <= 12
    && Number(day) >= 1 && Number(day) <= daysInMonth
    && Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60;
}

export async function sandboxFleet(store: SentryV4SandboxStore): Promise<SentryV4VehicleLocation[]> {
  const value = await store.get(SANDBOX_FLEET_KEY) ?? [];
  // Validate, but preserve the original GPS timestamp representation.
  GetSentryV4FleetLocationsResponse.parse(value);
  return (value as SentryV4VehicleLocation[]).map((vehicle) => ({
    ...vehicle,
    location: vehicle.location && validSentryTimestamp(vehicle.location.timestamp)
      && Date.parse(vehicle.location.timestamp) <= Date.now()
      ? vehicle.location : null,
  }));
}

export async function sandboxShifts(store: SentryV4SandboxStore): Promise<SentryV4WorkShift[]> {
  const value = await store.get(SANDBOX_SHIFTS_KEY) ?? [];
  GetSentryV4WorkShiftsResponse.parse(value);
  return value as SentryV4WorkShift[];
}

/** Explicit fixture setup, not online-status inference or copying live drivers. */
export function validateSandboxFixtures(value: unknown): {
  sandbox_only: true;
  fleet: SentryV4VehicleLocation[];
  shifts: SentryV4WorkShift[];
  bindings: SandboxBinding[];
} {
  if (!value || typeof value !== "object" || !("sandbox_only" in value) || value.sandbox_only !== true) {
    throw new Error("Fixture file must declare sandbox_only: true");
  }
  if (!("fleet" in value) || !("shifts" in value) || !("bindings" in value) || !Array.isArray(value.bindings)) {
    throw new Error("Fixture file must include fleet, shifts and explicit Sentry ID bindings arrays");
  }
  const fixtures = value;
  GetSentryV4FleetLocationsResponse.parse(fixtures.fleet);
  GetSentryV4WorkShiftsResponse.parse(fixtures.shifts);
  const fleet = fixtures.fleet as SentryV4VehicleLocation[];
  const shifts = fixtures.shifts as SentryV4WorkShift[];
  const bindings = fixtures.bindings as SandboxBinding[];
  for (const binding of bindings) {
    if (!binding || !Number.isSafeInteger(binding.driver_id) || binding.driver_id <= 0
      || !Number.isSafeInteger(binding.vehicle_id) || binding.vehicle_id <= 0
      || !fleet.some((vehicle) => vehicle.license_plate_number === binding.license_plate_number)) {
      throw new Error("Each Sentry ID binding must reference an explicit sandbox fleet vehicle");
    }
  }
  for (const binding of bindings) {
    if (bindings.some((other) => other.vehicle_id === binding.vehicle_id
      && other.license_plate_number !== binding.license_plate_number)) {
      throw new Error("One Sentry vehicle ID cannot refer to different license plates");
    }
  }
  if (new Set(fleet.map((vehicle) => vehicle.license_plate_number)).size !== fleet.length) {
    throw new Error("Sandbox fleet has duplicate license plates");
  }
  for (const vehicle of fleet) {
    if (vehicle.location && (!validSentryTimestamp(vehicle.location.timestamp)
      || Date.parse(vehicle.location.timestamp) > Date.now())) {
      throw new Error("GPS requires an actual, non-future ISO8601 timestamp");
    }
  }
  for (const shift of shifts) {
    if (!validSentryTimestamp(shift.start_timestamp) || !validSentryTimestamp(shift.end_timestamp)
      || Date.parse(shift.start_timestamp) > Date.parse(shift.end_timestamp)) {
      throw new Error("Shift must have a valid start/end time range");
    }
    if (!bindings.some((binding) => binding.driver_id === shift.driver.id && binding.vehicle_id === shift.vehicle.id)) {
      throw new Error("Shift Sentry driver and vehicle IDs must have an explicit binding");
    }
  }
  return { sandbox_only: true, fleet, shifts, bindings };
}
