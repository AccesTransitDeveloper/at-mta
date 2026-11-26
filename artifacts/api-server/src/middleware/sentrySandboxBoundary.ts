import type { RequestHandler } from "express";

export interface SentrySandboxBoundaryConfig {
  host?: string;
  production: boolean;
}

function normalizedHost(value?: string): string | undefined {
  const host = value?.trim().toLowerCase().replace(/\.$/, "");
  // Configuration must be a hostname, not a URL, wildcard, or forwarded chain.
  if (!host || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)
    || host.includes("..")) return undefined;
  return host;
}

/**
 * A hostname alias does not isolate an application by itself. On the dedicated
 * host, expose only the sandbox callbacks and health check; leave ordinary
 * admin/Core/broker routes unchanged on the main host.
 * This is API/data isolation inside the existing service, not a separate server.
 */
export function createSentrySandboxBoundary(
  config: () => SentrySandboxBoundaryConfig,
): RequestHandler {
  return (req, res, next) => {
    const settings = config();
    const host = normalizedHost(settings.host);
    const callback = req.path === "/api/sentry/v4"
      || req.path.startsWith("/api/sentry/v4/");
    const dedicated = host !== undefined && normalizedHost(req.hostname) === host;

    if (settings.production && !host && callback) {
      res.set("Cache-Control", "no-store");
      res.status(503).json({ error: "Sentry sandbox hostname is not configured" });
      return;
    }
    if (dedicated && !callback && req.path !== "/api/healthz") {
      res.set("Cache-Control", "no-store");
      res.status(404).json({ error: "Only Sentry sandbox callbacks are available on this host" });
      return;
    }
    if (settings.production && callback && !dedicated) {
      res.set("Cache-Control", "no-store");
      res.status(404).json({ error: "Sentry sandbox callbacks are available only on their dedicated host" });
      return;
    }
    next();
  };
}
