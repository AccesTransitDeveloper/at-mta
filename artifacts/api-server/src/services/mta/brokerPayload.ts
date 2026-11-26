import { decodeRawProto } from "./triplinkClient.js";

const credentialKey = /^(authorization|proxyauthorization|headers|cookies?|password|passwd|credentials?|accesstoken|refreshtoken|bearertoken|idtoken|token|apikey|apisecret|secret|hmacsecret|brokerhmacsecret|signature|sessionid|sessiontoken|privatekey)$/i;
const normalizeKey = (key: string) => key.replace(/[^a-z0-9]/gi, "");

/** Only call with the trip body, never an HTTP response/headers or auth reply. */
export function sanitizeBrokerPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeBrokerPayload);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, data]) => [
      key,
      credentialKey.test(normalizeKey(key)) ? "[REDACTED]" : sanitizeBrokerPayload(data),
    ]));
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") {
    if (/^Bearer\s+\S+$/i.test(value)) return "[REDACTED]";
    if (/^https?:\/\//i.test(value)) {
      try {
        const url = new URL(value);
        let changed = false;
        if (url.username || url.password) {
          url.username = "";
          url.password = "";
          changed = true;
        }
        for (const key of [...url.searchParams.keys()]) {
          if (credentialKey.test(normalizeKey(key))) {
            url.searchParams.set(key, "[REDACTED]");
            changed = true;
          }
        }
        return changed ? url.toString() : value;
      } catch { /* Not a URL: preserve broker text verbatim. */ }
    }
    return value;
  }
  return value ?? null;
}

/** Preserve unknown and repeated protobuf fields without inventing a schema.
 * The original single-trip message is kept losslessly for later schema decoding.
 * Never pass the outer auth/session response or gRPC trailers here.
 */
export function captureTripProtobuf(message: Buffer): Record<string, unknown> {
  const fields = Object.fromEntries([...decodeRawProto(message)].map(([number, values]) => [
    `field_${number}`,
    values.map(({ wireType, value }) => {
      if (typeof value === "bigint") return { wireType, value: value.toString() };
      const text = value.toString("utf8");
      return {
        wireType,
        base64: value.toString("base64"),
        ...(wireType === 2 && !/[\u0000-\u0008\u000b-\u001f\ufffd]/u.test(text) ? { text } : {}),
      };
    }),
  ]));
  return { format: "protobuf", messageBase64: message.toString("base64"), fields };
}

export function brokerSnapshot(source: string, payload: unknown): Record<string, unknown> {
  return { [source]: { receivedAt: new Date().toISOString(), payload: sanitizeBrokerPayload(payload) } };
}