import { type Request, type Response, type NextFunction } from 'express';

/**
 * Express middleware: reject requests without a valid admin session.
 * Applied to admin routes after public health/auth, broker webhooks,
 * and the independently Core-bearer-authenticated driver-app router.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.session.authenticated) {
    next();
    return;
  }
  res.status(401).json({ error: 'Unauthorized — please log in' });
}
