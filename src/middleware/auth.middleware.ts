import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';
import { getJwtSecret } from '../config/jwt';

const getSecret = () => getJwtSecret();

// Extend Express Request type
declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        role: string;
        email: string;
      };
    }
  }
}

/**
 * Extracts and verifies JWT from Authorization header or accessToken cookie.
 * Attaches decoded user to req.user
 */
const isUsableToken = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return Boolean(trimmed) && trimmed !== 'null' && trimmed !== 'undefined';
};

const extractCandidateTokens = (req: Request): string[] => {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (raw: unknown) => {
    if (!isUsableToken(raw)) return;
    const clean = raw.trim().replace(/^Bearer\s+/i, '').trim();
    if (isUsableToken(clean) && !seen.has(clean)) {
      seen.add(clean);
      candidates.push(clean);
    }
  };

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    addCandidate(authHeader.slice(7));
  }

  if (req.cookies) {
    addCandidate(req.cookies.accessToken);
    addCandidate(req.cookies.token);
    addCandidate(req.cookies.admin_token);
  }

  return candidates;
};

export const requireAuth = (req: Request, res: Response, next: NextFunction) => {
  const candidates = extractCandidateTokens(req);
  if (candidates.length === 0) {
    return res.status(401).json({ success: false, error: 'Authentication required. Please login.' });
  }

  for (const token of candidates) {
    try {
      const decoded = jwt.verify(token, getSecret()) as { id: string; role: string; email: string };
      req.user = decoded;
      return next();
    } catch {
      // Try next candidate token before failing with 401
    }
  }

  return res.status(401).json({ success: false, error: 'Invalid or expired token. Please login again.' });
};

/**
 * Optional authentication: decodes user if token exists, otherwise proceeds as guest
 */
export const optionalAuth = (req: Request, res: Response, next: NextFunction) => {
  const candidates = extractCandidateTokens(req);
  for (const token of candidates) {
    try {
      const decoded = jwt.verify(token, getSecret()) as { id: string; role: string; email: string };
      req.user = decoded;
      break;
    } catch {
      // Try next candidate or continue as guest
    }
  }
  next();
};

/**
 * Requires the user to have ADMIN or SUPER_ADMIN role
 * Evaluates authorization header and candidate cookies (accessToken, admin_token, token)
 * Resiliently checks database admin tables if necessary to prevent false 403 blocks
 */
export const requireAdmin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const candidateTokens: string[] = [];

    // 1. Authorization header
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      candidateTokens.push(authHeader.split(' ')[1]);
    }

    // 2. Cookie tokens
    if (req.cookies) {
      if (req.cookies.admin_token) candidateTokens.push(req.cookies.admin_token);
      if (req.cookies.accessToken) candidateTokens.push(req.cookies.accessToken);
      if (req.cookies.token) candidateTokens.push(req.cookies.token);
    }

    const secret = getSecret();

    // Try decoding candidate tokens for an admin role
    for (const tok of candidateTokens) {
      try {
        const decoded = jwt.verify(tok, secret) as { id: string; role: string; email: string };
        const role = String(decoded?.role || '').trim().toUpperCase();
        if (role === 'ADMIN' || role === 'SUPER_ADMIN' || role === 'MANAGER') {
          req.user = decoded;
          return next();
        }
      } catch {
        // Continue checking other candidates
      }
    }

    // Fallback: If any decoded user exists, check if their ID or email exists in Admin or Manager tables
    for (const tok of candidateTokens) {
      try {
        const decoded = jwt.verify(tok, secret) as { id: string; role: string; email: string };
        if (decoded?.id || decoded?.email) {
          const adminRecord = await prisma.admin.findFirst({
            where: {
              OR: [
                decoded.id ? { id: decoded.id } : {},
                decoded.email ? { email: decoded.email } : {},
              ].filter(o => Object.keys(o).length > 0)
            }
          });
          if (adminRecord) {
            req.user = { id: adminRecord.id, role: adminRecord.role || 'ADMIN', email: adminRecord.email };
            return next();
          }

          const managerRecord = await (prisma as any).manager.findFirst({
            where: {
              OR: [
                decoded.id ? { id: decoded.id } : {},
                decoded.email ? { email: decoded.email } : {},
              ].filter(o => Object.keys(o).length > 0)
            }
          });
          if (managerRecord) {
            req.user = { id: managerRecord.id, role: 'MANAGER', email: managerRecord.email };
            return next();
          }
        }
      } catch {
        // Ignore and continue
      }
    }

    return res.status(403).json({ success: false, error: 'Admin access required. Please login as admin.' });
  } catch (err: any) {
    console.error('Admin authorization error:', err);
    return res.status(500).json({ success: false, error: 'Admin authorization failed.' });
  }
};

/**
 * Requires the user to have PARTNER role
 */
export const requirePartner = (req: Request, res: Response, next: NextFunction) => {
  requireAuth(req, res, () => {
    const role = String(req.user?.role || '').trim().toUpperCase();
    if (role !== 'PARTNER') {
      return res.status(403).json({ success: false, error: 'Partner access required.' });
    }
    next();
  });
};

/**
 * Requires the user to have MANAGER role
 */
export const requireManager = (req: Request, res: Response, next: NextFunction) => {
  requireAuth(req, res, () => {
    const role = String(req.user?.role || '').trim().toUpperCase();
    if (role !== 'MANAGER' && role !== 'ADMIN' && role !== 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, error: 'Manager access required.' });
    }
    next();
  });
};

export { getJwtSecret };
