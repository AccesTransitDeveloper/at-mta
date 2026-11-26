/**
 * Select exactly one callback key. Legacy-key reuse is explicit and sandbox-only;
 * a missing/unknown selection must never fall back to another credential.
 * Never log this result: it contains an authentication secret.
 */
export function sentryV4CallbackConfig(env: Readonly<Record<string, string | undefined>>) {
  if (env["SENTRY_V4_CALLBACKS_MODE"] !== "sandbox") {
    return { enabled: false, key: undefined };
  }
  const source = env["SENTRY_V4_CALLBACK_KEY_SOURCE"] ?? "dedicated";
  const key = source === "dedicated" ? env["SENTRY_V4_CALLBACK_KEY"]
    : source === "legacy" ? env["SENTRY_API_KEY"] : undefined;
  return { enabled: true, key };
}
