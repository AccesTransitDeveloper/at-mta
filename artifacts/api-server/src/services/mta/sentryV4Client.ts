import { logger } from '../../lib/logger.js';

const SENTRY_V4_BASE_URL = (
  process.env['SENTRY_V4_BASE_URL'] ?? 'https://dsp-integration.test.sentryms.com'
).replace(/\/+$/, '');
const SENTRY_V4_USERNAME = process.env['SENTRY_V4_USERNAME'];
const SENTRY_V4_PASSWORD = process.env['SENTRY_V4_PASSWORD'];

type VehicleStatusId = 1 | 2 | 3;
type VehicleTypeId = 1 | 3 | 6;
type LicensePlateCategoryId = 1 | 2 | 3 | 4 | 5;
type CommercialLicenseTypeId = 1 | 2 | 3 | 4 | 5;

export interface SentryV4DocumentCredential {
  document_url?: string | null;
  effective_date?: string | null;
  expiration_date?: string | null;
}

export interface SentryV4DmvRegistration extends SentryV4DocumentCredential {
  license_plate_number?: string | null;
  license_plate_category_id?: LicensePlateCategoryId | null;
  state_code?: string | null;
}

export interface SentryV4CommercialLicense extends SentryV4DocumentCredential {
  license_number?: string | null;
  type_id?: CommercialLicenseTypeId | null;
}

export interface SentryV4Insurance extends SentryV4DocumentCredential {
  policy_number?: string | null;
  insurer_name?: string | null;
}

/**
 * The create and update contract from Sentry API v4.10 vehicles.yaml.
 * Sentry validates business-specific constraints and returns 422 for an
 * otherwise well-formed payload that has invalid property values.
 */
export interface SentryV4VehicleInput {
  vin?: string | null;
  fleet_number?: string | null;
  production_year?: number | null;
  type_id?: VehicleTypeId | null;
  make?: string | null;
  model?: string | null;
  color?: string | null;
  seat_number?: number | null;
  status_id?: VehicleStatusId | null;
  dmv_registration?: SentryV4DmvRegistration | null;
  extra_commercial_license?: SentryV4CommercialLicense | null;
  insurance?: SentryV4Insurance | null;
  inspection?: SentryV4DocumentCredential | null;
}

export interface SentryV4Vehicle extends SentryV4VehicleInput {
  id: number;
  extra_commercial_licenses?: SentryV4CommercialLicense[];
  credentials_status_id?: number;
  credentials_status_note?: string | null;
}

export class SentryV4ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly endpoint: string,
  ) {
    super(message);
    this.name = 'SentryV4ApiError';
  }
}

export function isSentryV4Configured(): boolean {
  return Boolean(SENTRY_V4_USERNAME && SENTRY_V4_PASSWORD);
}

function authorizationHeader(): string {
  if (!SENTRY_V4_USERNAME || !SENTRY_V4_PASSWORD) {
    throw new Error(
      'Sentry API v4 is not configured. Set SENTRY_V4_USERNAME and SENTRY_V4_PASSWORD.',
    );
  }

  return `Basic ${Buffer.from(`${SENTRY_V4_USERNAME}:${SENTRY_V4_PASSWORD}`, 'utf8').toString('base64')}`;
}

async function sentryRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const endpoint = `${SENTRY_V4_BASE_URL}${path}`;
  const response = await fetch(endpoint, {
    ...options,
    headers: {
      Accept: 'application/json',
      Authorization: authorizationHeader(),
      ...options.headers,
    },
  });

  const body = await response.text();
  let parsed: unknown = null;
  if (body) {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = body;
    }
  }

  if (!response.ok) {
    const apiMessage = typeof parsed === 'object' && parsed !== null && 'error' in parsed
      ? String(parsed.error)
      : `Sentry API returned HTTP ${response.status}`;

    logger.warn(
      { status: response.status, path },
      'Sentry v4: API request failed',
    );
    throw new SentryV4ApiError(apiMessage, response.status, path);
  }

  return parsed as T;
}

export async function createSentryVehicle(
  vehicle: SentryV4VehicleInput,
): Promise<SentryV4Vehicle> {
  return sentryRequest<SentryV4Vehicle>(
    '/rest/transportation_provider_facade/v4.0/vehicles.json',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(vehicle),
    },
  );
}

export async function updateSentryVehicle(
  sentryVehicleId: number,
  vehicle: SentryV4VehicleInput,
): Promise<SentryV4Vehicle> {
  return sentryRequest<SentryV4Vehicle>(
    `/rest/transportation_provider_facade/v4.0/vehicles/${sentryVehicleId}.json`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(vehicle),
    },
  );
}

export async function getSentryVehicle(sentryVehicleId: number): Promise<SentryV4Vehicle> {
  return sentryRequest<SentryV4Vehicle>(
    `/rest/transportation_provider_facade/v4.0/vehicles/${sentryVehicleId}.json`,
  );
}

export async function listSentryVehicles(options: {
  pageSize?: number;
  page?: number;
  pageCount?: number;
  filters?: Record<string, string | number>;
} = {}): Promise<SentryV4Vehicle[]> {
  const params = new URLSearchParams();
  if (options.pageSize !== undefined) params.set('page_size', String(options.pageSize));
  if (options.page !== undefined) params.set('page', String(options.page));
  if (options.pageCount !== undefined) params.set('page_count', String(options.pageCount));
  for (const [key, value] of Object.entries(options.filters ?? {})) {
    params.set(key, String(value));
  }

  const query = params.size > 0 ? `?${params.toString()}` : '';
  return sentryRequest<SentryV4Vehicle[]>(
    `/rest/transportation_provider_facade/v4.0/vehicles.json${query}`,
  );
}

export async function deactivateSentryVehicle(
  sentryVehicleId: number,
): Promise<{ result: string }> {
  return sentryRequest<{ result: string }>(
    `/rest/transportation_provider_facade/v4.0/vehicles/deactivate/${sentryVehicleId}.json`,
    { method: 'POST' },
  );
}