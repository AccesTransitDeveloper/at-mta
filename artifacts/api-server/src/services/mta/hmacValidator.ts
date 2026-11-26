import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Validates an HMAC-SHA256 webhook signature from a broker.
 *
 * The broker is expected to send the signature in the
 * `X-Broker-Signature` header as `sha256=<hex-digest>`.
 *
 * Returns true if the signature is valid, false otherwise.
 */
export function validateBrokerHmac(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader) return false;

  const prefix = "sha256=";
  if (!signatureHeader.startsWith(prefix)) return false;

  const receivedHex = signatureHeader.slice(prefix.length);
  const expectedHex = createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");

  try {
    return timingSafeEqual(
      Buffer.from(receivedHex, "hex"),
      Buffer.from(expectedHex, "hex"),
    );
  } catch {
    // Buffer lengths differ → invalid
    return false;
  }
}

/**
 * Generates an HMAC-SHA256 signature for outbound broker webhooks.
 * Produces `sha256=<hex-digest>`.
 */
export function signOutboundPayload(body: string, secret: string): string {
  const hex = createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${hex}`;
}
