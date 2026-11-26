/**
 * Admin panel authentication.
 *
 * Simple single-user session auth:
 *   POST /api/auth/login   — { password } → sets session cookie
 *   GET  /api/auth/me      — returns { authenticated, user } or 401
 *   POST /api/auth/logout  — destroys session
 *
 * Password is read from ADMIN_PASSWORD env var.
 * Falls back to "admin" in development and logs a warning.
 */

import { Router, type Request, type Response } from 'express';
import { logger } from '../lib/logger.js';

const router = Router();

function getAdminPassword(): string {
  const pw = process.env['ADMIN_PASSWORD'];
  if (!pw) {
    if (process.env['NODE_ENV'] !== 'production') {
      logger.warn('ADMIN_PASSWORD not set — using default "admin". Set it before going to production.');
      return 'admin';
    }
    throw new Error('ADMIN_PASSWORD environment variable must be set in production');
  }
  return pw;
}

type LoginIdentity = {
  user: string;
  role: "administrator" | "financial_manager" | "dispatcher";
  password: string;
};

function getLoginIdentities(): LoginIdentity[] {
  const identities: LoginIdentity[] = [{
    user: "admin",
    role: "administrator",
    password: getAdminPassword(),
  }];

  const financialManagerPassword = process.env["FINANCIAL_MANAGER_PASSWORD"];
  if (financialManagerPassword) {
    identities.push({
      user: "financial-manager",
      role: "financial_manager",
      password: financialManagerPassword,
    });
  }

  const dispatcherPassword = process.env["DISPATCHER_PASSWORD"];
  if (dispatcherPassword) {
    identities.push({
      user: "dispatcher",
      role: "dispatcher",
      password: dispatcherPassword,
    });
  }

  return identities;
}

/** POST /api/auth/login */
router.post('/auth/login', (req: Request, res: Response) => {
  const { password } = req.body as { password?: string };

  if (!password || typeof password !== 'string') {
    res.status(400).json({ ok: false, message: 'password is required' });
    return;
  }

  let identities: LoginIdentity[];
  try {
    identities = getLoginIdentities();
  } catch (err) {
    logger.error({ err }, 'Auth: cannot determine admin password');
    res.status(500).json({ ok: false, message: 'Server auth configuration error' });
    return;
  }

  const identity = identities.find((candidate) => candidate.password === password);
  if (!identity) {
    logger.warn({ ip: req.ip }, 'Auth: failed login attempt');
    res.status(401).json({ ok: false, message: 'Invalid password' });
    return;
  }

  req.session['authenticated'] = true;
  req.session.role = identity.role;
  req.session.save((err) => {
    if (err) {
      logger.error({ err }, 'Auth: session save error');
      res.status(500).json({ ok: false, message: 'Session error' });
      return;
    }
    logger.info({ ip: req.ip }, 'Auth: login successful');
    res.json({ ok: true, user: identity.user, role: identity.role });
  });
});

/** GET /api/auth/me */
router.get('/auth/me', (req: Request, res: Response) => {
  if (req.session['authenticated']) {
    res.json({
      authenticated: true,
      user: 'admin',
      role: req.session.role ?? "administrator",
    });
  } else {
    res.status(401).json({ authenticated: false });
  }
});

/** POST /api/auth/logout */
router.post('/auth/logout', (req: Request, res: Response) => {
  req.session.destroy((err) => {
    if (err) {
      logger.warn({ err }, 'Auth: session destroy error');
    }
    res.clearCookie('connect.sid');
    res.json({ ok: true });
  });
});

export default router;
