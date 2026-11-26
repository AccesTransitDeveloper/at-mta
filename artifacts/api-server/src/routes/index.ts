import { Router, type IRouter } from "express";
import healthRouter from "./health";
import authRouter from "./auth.js";
import mtaWebhookRouter from "./mta/webhook";
import mtaDriverAppRouter from "./mta/driverApp";
import mtaDrivingTimeRouter from "./mta/drivingTime.js";
import mtaTripsRouter from "./mta/trips";
import mtaDriversRouter from "./mta/drivers";
import { createTax1099Router } from "./mta/tax1099.js";
import { tax1099Store } from "../services/mta/tax1099Store.js";
import mtaCommissionsRouter from "./mta/commissions";
import mtaFinanceRouter from "./mta/finance";
import mtaTripLinkRouter from "./mta/triplink";
import mtaMyleRouter from "./mta/myle";
import sentryRouter from "./sentry/index.js";
import { createSentryV4Router } from "./sentry/v4.js";
import { sentryV4SandboxStore } from "../services/mta/sentryV4SandboxStore.js";
import { sentryV4CallbackConfig } from "../services/mta/sentryV4Config.js";
import { requireAuth } from "../middleware/requireAuth.js";

const router: IRouter = Router();

// Public routes — no auth required
router.use(healthRouter);
router.use(authRouter);
// Sentry is an external broker and cannot hold an AT browser session.
// Its routes authenticate with the integration key at the route boundary.
router.use(sentryRouter);
router.use(createSentryV4Router(sentryV4SandboxStore, () => sentryV4CallbackConfig(process.env)));
// Driver app authenticates each request with the forwarded Core bearer token.
router.use(mtaDriverAppRouter);
// Separate HMAC-authenticated service boundary, not an admin/browser session.
router.use(mtaDrivingTimeRouter);

// All remaining /api routes require a valid admin session
router.use(requireAuth);
router.use(mtaWebhookRouter);
router.use(mtaTripsRouter);
router.use(mtaDriversRouter);
router.use(createTax1099Router(tax1099Store));
router.use(mtaCommissionsRouter);
router.use(mtaFinanceRouter);
router.use(mtaTripLinkRouter);
router.use(mtaMyleRouter);

export default router;
