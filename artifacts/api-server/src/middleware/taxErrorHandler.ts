import type { ErrorRequestHandler } from "express";

// Body-parser errors happen before routers and may contain tax input fragments.
// Keep both the response and logs independent of the raw error/body.
export const taxErrorHandler: ErrorRequestHandler = (error: unknown, req, res, _next) => {
  const type = error && typeof error === "object" && "type" in error ? error.type : undefined;
  const status = type === "entity.too.large" ? 413 : type === "entity.parse.failed" ? 400 : 500;
  if (status === 500) req.log?.error("Tax request failed; sensitive details omitted");
  res.set("Cache-Control", "no-store, private");
  res.status(status).json({
    error: status === 413 ? "Tax request is too large."
      : status === 400 ? "Malformed tax request JSON."
      : "Unable to process the tax request. No IRS filing was performed.",
  });
};
