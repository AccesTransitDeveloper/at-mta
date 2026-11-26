export function canReadBrokerPayload(role: string, method: string, path: string): boolean {
  return role === "administrator" && method === "GET" && /^\/mta\/trips\/\d+\/?$/.test(path);
}

/** Full passenger/financial payloads are not part of driver or dispatcher APIs. */
export function hideBrokerPayload(body: unknown, allowed: boolean): unknown {
  if (allowed) return body;
  // Preserve Date.toJSON(): walking a Date's entries would replace it with {},
  // breaking timestamps in trip list, detail and mutation responses.
  if (body instanceof Date) return body;
  if (Array.isArray(body)) return body.map((item) => hideBrokerPayload(item, false));
  if (body && typeof body === "object") {
    return Object.fromEntries(Object.entries(body).map(([key, value]) => [
      key, key === "brokerData" ? null : hideBrokerPayload(value, false),
    ]));
  }
  return body;
}