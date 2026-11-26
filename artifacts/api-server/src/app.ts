import express, { type Express } from "express";
import type { Request, Response, NextFunction } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import session from "express-session";
import router from "./routes";
import { logger } from "./lib/logger";
import { createSentrySandboxBoundary } from "./middleware/sentrySandboxBoundary.js";
import { taxErrorHandler } from "./middleware/taxErrorHandler.js";

const app: Express = express();

// Trust Replit's reverse proxy so Express sees the connection as HTTPS
// (required for Set-Cookie: Secure to work behind a TLS-terminating proxy)
app.set('trust proxy', 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
// Run before sessions/body parsing so Sentry cannot fall into admin-login paths,
// and the dedicated hostname cannot access the live MTA/Core/broker API.
app.use(createSentrySandboxBoundary(() => ({
  host: process.env["SENTRY_V4_CALLBACK_HOST"],
  production: process.env["NODE_ENV"] === "production",
})));
app.use(
  session({
    secret: process.env['SESSION_SECRET'] ?? 'dev-secret-change-me',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: process.env['NODE_ENV'] === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    },
  }),
);
app.use(cors({ origin: true, credentials: true }));
// Sentry sends batches with complete nested trip snapshots. Keep their finite
// body limit independent of the existing admin API's default JSON limit.
app.use("/api/sentry/v4", express.json({ limit: "1mb" }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Accept raw XML bodies for Sentry webhook (Transintel format)
app.use(express.text({ type: ['application/xml', 'text/xml', 'text/plain', '*/*'], limit: '1mb' }));

app.use("/api", router);
app.use("/api/mta/drivers/:id/tax", taxErrorHandler);

app.use("/api/sentry/v4", (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const type = err && typeof err === "object" && "type" in err ? err.type : undefined;
  const status = type === "entity.too.large" ? 413 : type === "entity.parse.failed" ? 400 : 500;
  // Parser errors can contain pieces of the request body. Do not log/echo them.
  res.status(status).json({ error: status === 413 ? "JSON body exceeds 1 MiB"
    : status === 400 ? "Malformed JSON" : "Sandbox processing failed" });
});

export default app;
