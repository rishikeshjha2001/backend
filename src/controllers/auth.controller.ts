import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import Razorpay from 'razorpay';

import { getJwtSecret } from '../config/jwt';
import { verifyFirebaseIdToken } from '../services/firebaseAuth.service';

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID || '',
  key_secret: process.env.RAZORPAY_KEY_SECRET || '',
});

// Helper: generate JWT token and set HTTP-only cookie
const resolveCookiePolicy = (res: Response) => {
  const req = res.req;
  const forwardedProto = req?.headers?.['x-forwarded-proto'];
  const proto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  const hostHeader = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '');
  const originHeader = String(req?.headers?.origin || req?.headers?.referer || '');
  const clientIsLocal =
    /^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?/i.test(originHeader) ||
    (!originHeader && /^(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/i.test(hostHeader) && process.env.NODE_ENV !== 'production');
  const isHttps = Boolean(
    req?.secure ||
    (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') ||
    originHeader.startsWith('https://')
  );
  const isHappylokamHost = hostHeader.includes('happylokam.com') || originHeader.includes('happylokam.com');
  const useProdCrossDomainCookie =
    !clientIsLocal &&
    isHttps &&
    (isHappylokamHost ||
      process.env.COOKIE_DOMAIN === '.happylokam.com' ||
      (process.env.FRONTEND_URL || '').includes('happylokam.com') ||
      process.env.NODE_ENV === 'production');

  return {
    httpOnly: true,
    secure: useProdCrossDomainCookie,
    sameSite: (useProdCrossDomainCookie ? 'none' : 'lax') as 'none' | 'lax',
    domain: isHappylokamHost && useProdCrossDomainCookie ? '.happylokam.com' : undefined,
    path: '/'
  };
};

const generateTokenAndSetCookie = (res: Response, payload: { id: string; role: string; email: string }) => {
  const token = jwt.sign(payload, getJwtSecret(), { expiresIn: '7d' });

  res.cookie('accessToken', token, {
    ...resolveCookiePolicy(res),
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  });

  return token;
};

// Helper: generate unique HLP ID for partners
const generateHlpId = async (): Promise<string> => {
  const count = await prisma.partner.count();
  const nextNumber = 1708 + count;
  return `hlpr${nextNumber.toString().padStart(6, '0')}`;
};

// Helper: generate referral code
const generateReferralCode = (): string => {
  return 'HAPPY' + Math.random().toString(36).substring(2, 8).toUpperCase();
};

// ==========================================
// CUSTOMER REGISTER
// ==========================================
export const registerUser = async (req: Request, res: Response) => {
  try {
    const { name, email, phone, gender, password, firebaseUid, location } = req.body || {};

    if (!name || (!email && !phone)) {
      return res.status(400).json({ success: false, error: 'Name, and email or phone are required.' });
    }

    if (!password && !firebaseUid) {
      return res.status(400).json({ success: false, error: 'Password or Firebase Auth is required.' });
    }

    // Check if email already exists
    if (email) {
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        return res.status(409).json({ success: false, error: 'An account with this email already exists.' });
      }
    }

    if (phone) {
      const existingPhone = await prisma.user.findFirst({ where: { phone } });
      if (existingPhone) {
        return res.status(409).json({ success: false, error: 'An account with this phone number already exists.' });
      }
    }

    // Hash password
    const salt = await bcrypt.genSalt(12);
    const passwordHash = await bcrypt.hash(password || firebaseUid, salt);

    const user = await prisma.user.create({
      data: {
        name,
        email: email || `${phone}@happylokam.local`, // Fallback email if only phone is provided
        phone: phone || null,
        gender: gender || null,
        passwordHash,
        role: 'USER',
        referralCode: generateReferralCode()
      }
    });

    const token = generateTokenAndSetCookie(res, { id: user.id, role: 'USER', email: user.email });

    res.status(201).json({
      success: true,
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        gender: user.gender,
        walletBalance: user.walletBalance || 0,
        location: location || null,
        role: 'USER',
      }
    });
  } catch (error: any) {
    console.error('Register error:', error);
    res.status(500).json({ success: false, error: 'Registration failed. Please try again.' });
  }
};

// ==========================================
// PARTNER REGISTER
// ==========================================
export const registerPartner = async (req: Request, res: Response) => {
  return res.status(403).json({ success: false, error: 'Partners cannot register themselves. Please contact an area manager.' });
};

// ==========================================
// UNIFIED LOGIN (User, Partner, Admin, Manager)
// ==========================================



// ==========================================
// UNIFIED LOGIN (User, Partner, Admin)
// ==========================================
export const login = async (req: Request, res: Response) => {
  try {
    const { email, phone, password, hlpId } = req.body || {};
    const rawIdentifier = (email || phone || '').trim();
    const cleanDigits = rawIdentifier.replace(/\D/g, '');

    if (!password) {
      return res.status(400).json({ success: false, error: 'Password is required.' });
    }

    // 1. Check Admin table first
    if (rawIdentifier && rawIdentifier.includes('@')) {
      const admin = await prisma.admin.findFirst({
        where: { email: { equals: rawIdentifier, mode: 'insensitive' } }
      });
      if (admin) {
        const isValid = await bcrypt.compare(password, admin.passwordHash);
        if (!isValid) {
          return res.status(401).json({ success: false, error: 'Invalid credentials.' });
        }
        const token = generateTokenAndSetCookie(res, { id: admin.id, role: admin.role, email: admin.email });
        return res.status(200).json({
          success: true, token,
          user: { id: admin.id, name: admin.name, email: admin.email, role: admin.role }
        });
      }
    }

    // 1.5. Check Manager table
    if (rawIdentifier || hlpId) {
      let manager = null;
      if (hlpId) {
        manager = await prisma.manager.findFirst({
          where: { hlpId: { equals: String(hlpId).trim(), mode: 'insensitive' } }
        });
      } else {
        manager = await prisma.manager.findFirst({
          where: {
            OR: [
              { email: { equals: rawIdentifier, mode: 'insensitive' } },
              ...(cleanDigits.length >= 10 ? [{ phone: { contains: cleanDigits.slice(-10) } }] : []),
            ]
          }
        });
      }
      
      if (manager) {
        if (!manager.isActive) {
          return res.status(403).json({ success: false, error: 'Account is deactivated.' });
        }
        const isValid = await bcrypt.compare(password, manager.passwordHash);
        if (!isValid) {
          return res.status(401).json({ success: false, error: 'Invalid credentials.' });
        }
        const token = generateTokenAndSetCookie(res, { id: manager.id, role: 'MANAGER', email: manager.email });
        return res.status(200).json({
          success: true, token,
          user: { id: manager.id, name: manager.name, email: manager.email, role: 'MANAGER', location: manager.location, hlpId: manager.hlpId }
        });
      }
    }

    // 2. Check Partner table (by email or HLP ID or phone)
    let partner = null;
    if (hlpId) {
      partner = await prisma.partner.findFirst({
        where: { hlpId: { equals: String(hlpId).trim(), mode: 'insensitive' } }
      });
    } else if (rawIdentifier) {
      partner = await prisma.partner.findFirst({
        where: {
          OR: [
            { email: { equals: rawIdentifier, mode: 'insensitive' } },
            { hlpId: { equals: rawIdentifier, mode: 'insensitive' } },
            ...(cleanDigits.length >= 10 ? [{ phone: { contains: cleanDigits.slice(-10) } }] : []),
          ],
        },
      });
    }

    if (partner) {
      if (partner.status === 'REJECTED' || partner.status === 'SUSPENDED') {
        return res.status(403).json({
          success: false,
          error: `Partner account is ${partner.status.toLowerCase()}. Please contact support for reactivation.`,
        });
      }
      const isValid = await bcrypt.compare(password, partner.passwordHash);
      if (!isValid) {
        return res.status(401).json({ success: false, error: 'Invalid credentials.' });
      }
      const token = generateTokenAndSetCookie(res, { id: partner.id, role: 'PARTNER', email: partner.email });
      return res.status(200).json({
        success: true, token,
        user: { id: partner.id, name: partner.name, businessName: partner.businessName, email: partner.email, role: 'PARTNER', hlpId: partner.hlpId }
      });
    }

    // 3. Check User table
    if (rawIdentifier) {
      let user = await prisma.user.findFirst({
        where: {
          OR: [
            { email: { equals: rawIdentifier, mode: 'insensitive' } },
            ...(cleanDigits.length >= 10 ? [{ phone: { contains: cleanDigits.slice(-10) } }] : []),
          ],
        },
      });
      if (user) {
        const isValid = await bcrypt.compare(password, user.passwordHash);
        if (!isValid) {
          return res.status(401).json({ success: false, error: 'Invalid credentials.' });
        }
        const userRole = user.role || 'USER';
        const token = generateTokenAndSetCookie(res, { id: user.id, role: userRole, email: user.email });
        return res.status(200).json({
          success: true, token,
          user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: userRole }
        });
      }
    }

    return res.status(401).json({ success: false, error: 'No account found with these credentials.' });
  } catch (error: any) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, error: 'Login failed. Please try again.' });
  }
};

// ==========================================
// GET CURRENT USER PROFILE
// ==========================================
const resolveRequestToken = (req: Request): string | undefined => {
  const isClean = (v: unknown): v is string =>
    typeof v === 'string' && Boolean(v.trim()) && v.trim() !== 'null' && v.trim() !== 'undefined';

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const raw = authHeader.slice(7).trim();
    if (isClean(raw)) return raw;
  }
  const cookieToken = req.cookies?.accessToken || req.cookies?.token || req.cookies?.admin_token;
  if (isClean(cookieToken)) return cookieToken.trim();
  return undefined;
};

const fetchAuthPrincipal = async (id: string, role: string) => {
  if (role === 'SUPER_ADMIN' || role === 'ADMIN') {
    const admin = await prisma.admin.findUnique({ where: { id } });
    if (admin) {
      return { id: admin.id, name: admin.name, email: admin.email, role: admin.role };
    }
    const user = await prisma.user.findUnique({ where: { id } });
    if (user && (user.role === 'ADMIN' || user.role === 'SUPER_ADMIN')) {
      return { id: user.id, name: user.name, email: user.email, role: user.role };
    }
    return null;
  }

  if (role === 'MANAGER') {
    const manager = await prisma.manager.findUnique({ where: { id } });
    if (!manager) return null;
    return { id: manager.id, name: manager.name, email: manager.email, role: 'MANAGER', location: manager.location, hlpId: manager.hlpId };
  }

  if (role === 'PARTNER') {
    const partner = await prisma.partner.findUnique({ where: { id } });
    if (!partner) return null;
    return {
      id: partner.id, name: partner.name, email: partner.email, role: 'PARTNER',
      hlpId: partner.hlpId, businessName: partner.businessName, phone: partner.phone,
      isVerified: partner.isVerified, subscriptionStatus: partner.subscriptionStatus,
      referralCode: partner.referralCode, walletBalance: partner.walletBalance
    };
  }

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) return null;
  return { id: user.id, name: user.name, email: user.email, role: 'USER', phone: user.phone, profileImage: user.profileImage };
};

export const getSession = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) {
      return res.status(200).json({ success: true, authenticated: false, user: null });
    }
    const principal = await fetchAuthPrincipal(req.user.id, req.user.role);
    if (!principal) {
      return res.status(200).json({ success: true, authenticated: false, user: null });
    }
    return res.status(200).json({
      success: true,
      authenticated: true,
      token: resolveRequestToken(req),
      user: principal
    });
  } catch (error: any) {
    return res.status(200).json({ success: true, authenticated: false, user: null });
  }
};

export const getMe = async (req: Request, res: Response) => {
  try {
    const { id, role } = req.user!;
    const currentToken = resolveRequestToken(req);
    const principal = await fetchAuthPrincipal(id, role);
    if (!principal) {
      const label = role === 'MANAGER' ? 'Manager' : role === 'PARTNER' ? 'Partner' : (role === 'ADMIN' || role === 'SUPER_ADMIN') ? 'Admin' : 'User';
      return res.status(404).json({ success: false, error: `${label} not found.` });
    }
    return res.status(200).json({ success: true, token: currentToken, user: principal });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ==========================================
// ==========================================
// FIREBASE & GOOGLE LOGIN (Cryptographically Verified)
// ==========================================
export const firebaseLogin = async (req: Request, res: Response) => {
  try {
    const { role = 'USER', idToken, name: clientName, location } = req.body || {};

    // 1. Extract Firebase ID token from body or Authorization header
    const rawToken = idToken || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : null);
    if (!rawToken || typeof rawToken !== 'string' || rawToken.trim().length === 0) {
      return res.status(401).json({
        success: false,
        error: 'Cryptographically signed Firebase ID token is required for authentication.',
      });
    }

    // 2. Cryptographically verify Firebase / Google token against Google's public certs
    let verifiedUser;
    try {
      verifiedUser = await verifyFirebaseIdToken(rawToken);
    } catch (verifyErr: any) {
      return res.status(401).json({
        success: false,
        error: `Authentication failed: ${verifyErr.message || 'Invalid or forged token.'}`,
      });
    }

    const { uid: verifiedUid, email: verifiedEmail, phone: verifiedPhone } = verifiedUser;
    const effectiveEmail = verifiedEmail || (verifiedPhone ? `${verifiedPhone.replace(/\D/g, '')}@happylokam.local` : `${verifiedUid}@happylokam.local`);
    const displayName = verifiedUser.name || clientName || (verifiedPhone ? `User ${verifiedPhone.slice(-4)}` : effectiveEmail.split('@')[0]);

    if (role === 'PARTNER') {
      let partner = verifiedEmail ? await prisma.partner.findUnique({ where: { email: verifiedEmail } }) : null;
      if (!partner && verifiedPhone) {
        partner = await prisma.partner.findFirst({ where: { phone: verifiedPhone } });
      }
      if (partner) {
        const token = generateTokenAndSetCookie(res, { id: partner.id, role: 'PARTNER', email: partner.email });
        return res.status(200).json({
          success: true,
          token,
          user: {
            id: partner.id,
            name: partner.name,
            email: partner.email,
            role: 'PARTNER',
            hlpId: partner.hlpId,
            phone: partner.phone,
            isVerified: partner.isVerified,
            walletBalance: partner.walletBalance,
          },
        });
      }
      return res.status(404).json({
        success: false,
        error: 'Partner account not found for verified credentials. Please complete partner onboarding.',
      });
    }

    // Role USER (default)
    let user = verifiedEmail ? await prisma.user.findUnique({ where: { email: verifiedEmail } }) : null;
    if (!user && verifiedPhone) {
      user = await prisma.user.findFirst({ where: { phone: verifiedPhone } });
    }

    if (user) {
      const token = generateTokenAndSetCookie(res, { id: user.id, role: 'USER', email: user.email });
      return res.status(200).json({
        success: true,
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: 'USER',
          phone: user.phone,
          walletBalance: user.walletBalance,
        },
      });
    }

    // Create new user if account doesn't exist yet
    const salt = await bcrypt.genSalt(12);
    const passwordHash = await bcrypt.hash(`firebase_${verifiedUid}_${Date.now()}`, salt);

    user = await prisma.user.create({
      data: {
        name: displayName,
        email: effectiveEmail,
        passwordHash,
        phone: verifiedPhone || null,
        role: 'USER',
        referralCode: generateReferralCode(),
      },
    });

    const token = generateTokenAndSetCookie(res, { id: user.id, role: 'USER', email: user.email });
    return res.status(201).json({
      success: true,
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: 'USER',
        phone: user.phone,
        walletBalance: user.walletBalance,
      },
    });
  } catch (error: any) {
    console.error('Firebase login error:', error);
    res.status(500).json({ success: false, error: 'Firebase authentication failed.' });
  }
};

// ==========================================
// LOGOUT (Clear cookie)
// ==========================================
export const logout = async (req: Request, res: Response) => {
  res.clearCookie('accessToken', {
    path: '/',
    domain: '.happylokam.com'
  });
  res.clearCookie('accessToken', {
    path: '/'
  });
  res.status(200).json({ success: true, message: 'Logged out successfully.' });
};

// ==========================================
// REFRESH TOKEN (Extend session)
// ==========================================
export const refreshToken = async (req: Request, res: Response) => {
  try {
    const token = resolveRequestToken(req);
    if (!token) return res.status(401).json({ success: false, error: 'No token found' });

    // Verify existing token with secure secret
    const decoded = jwt.verify(token, getJwtSecret()) as any;

    // Generate new token with extended expiration
    const newToken = generateTokenAndSetCookie(res, { id: decoded.id, role: decoded.role, email: decoded.email });

    res.status(200).json({ success: true, token: newToken });
  } catch (error) {
    res.status(401).json({ success: false, error: 'Invalid or expired token' });
  }
};

// ==========================================
// USER & PARTNER: PHONE / EMAIL OTP VERIFICATION & SECURE PASSWORD RESET
// ==========================================

const hashUserOtp = (target: string, otp: string): string => {
  const salt = process.env.OTP_SALT || 'happylokam_otp_security_salt_2026';
  return crypto.createHash('sha256').update(`${target.trim().toLowerCase()}:${otp.trim()}:${salt}`).digest('hex');
};

const failedAuthOtpAttempts = new Map<string, { count: number; lockedUntil: number }>();

/**
 * POST /api/v1/auth/send-otp
 * Rate-limited: max 1 per 60s, max 5 per hour, 5-minute expiration
 */
export const sendAuthOtp = async (req: Request, res: Response) => {
  try {
    const { phoneOrEmail, purpose = 'RESET_PASSWORD' } = req.body;
    if (!phoneOrEmail || typeof phoneOrEmail !== 'string') {
      return res.status(400).json({ success: false, error: 'Phone number or email is required.' });
    }

    const cleanTarget = phoneOrEmail.trim().toLowerCase();
    const cleanPhone = cleanTarget.replace(/\D/g, '');

    // Check account existence for password resets or direct OTP logins
    if (purpose === 'RESET_PASSWORD' || purpose === 'LOGIN') {
      const userExists = await prisma.user.findFirst({
        where: {
          OR: [
            { email: { equals: cleanTarget, mode: 'insensitive' } },
            ...(cleanPhone.length >= 10 ? [{ phone: { contains: cleanPhone.slice(-10) } }] : []),
          ],
        },
      });

      const partnerExists = !userExists && (await prisma.partner.findFirst({
        where: {
          OR: [
            { email: { equals: cleanTarget, mode: 'insensitive' } },
            ...(cleanPhone.length >= 10 ? [{ phone: { contains: cleanPhone.slice(-10) } }] : []),
          ],
        },
      }));

      if (!userExists && !partnerExists) {
        return res.status(404).json({ success: false, error: 'No account registered with this phone number or email.' });
      }
    }

    // Lockout check
    const lockInfo = failedAuthOtpAttempts.get(cleanTarget);
    if (lockInfo && lockInfo.lockedUntil > Date.now()) {
      const waitMins = Math.ceil((lockInfo.lockedUntil - Date.now()) / (60 * 1000));
      return res.status(429).json({
        success: false,
        error: `Too many attempts. Account locked. Please try again after ${waitMins} minute(s).`,
      });
    }

    // 60-second cooldown
    const recent = await prisma.partnerOtp.findFirst({
      where: {
        phone: cleanTarget,
        createdAt: { gte: new Date(Date.now() - 60 * 1000) },
      },
    });
    if (recent) {
      return res.status(429).json({
        success: false,
        error: 'Please wait 60 seconds before requesting another OTP verification code.',
      });
    }

    // Hourly rate limit
    const hourlyCount = await prisma.partnerOtp.count({
      where: {
        phone: cleanTarget,
        createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      },
    });
    if (hourlyCount >= 5) {
      return res.status(429).json({
        success: false,
        error: 'Too many OTP requests. Please try again after 1 hour.',
      });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const hashedOtp = hashUserOtp(cleanTarget, otp);

    await prisma.partnerOtp.deleteMany({ where: { phone: cleanTarget } });
    await prisma.partnerOtp.create({
      data: {
        phone: cleanTarget,
        otp: hashedOtp,
        expiresAt,
        purpose,
      },
    });

    const masked = cleanTarget.includes('@')
      ? cleanTarget.replace(/(^.).*(@.*$)/, '$1***$2')
      : cleanTarget.slice(-4).padStart(cleanTarget.length, '*');
    console.log(`[AUTH AUDIT] OTP generated for ${masked}, expires in 5 minutes.`);

    return res.json({
      success: true,
      message: 'OTP sent successfully. Code valid for 5 minutes.',
      ...((process.env.NODE_ENV === 'test' || process.env.ALLOW_MOCK_AUTH === 'true' || process.env.NODE_ENV === 'development') && { otp }),
    });
  } catch (error: any) {
    console.error('sendAuthOtp error:', error);
    return res.status(500).json({ success: false, error: 'Failed to send OTP verification code.' });
  }
};

/**
 * POST /api/v1/auth/verify-otp
 */
export const verifyAuthOtp = async (req: Request, res: Response) => {
  try {
    const { phoneOrEmail, otp } = req.body;
    if (!phoneOrEmail || !otp) {
      return res.status(400).json({ success: false, error: 'Phone/Email and OTP are required.' });
    }

    const cleanTarget = String(phoneOrEmail).trim().toLowerCase();
    const cleanOtp = String(otp).trim();

    const lockInfo = failedAuthOtpAttempts.get(cleanTarget);
    if (lockInfo && lockInfo.lockedUntil > Date.now()) {
      const waitMins = Math.ceil((lockInfo.lockedUntil - Date.now()) / (60 * 1000));
      return res.status(429).json({
        success: false,
        error: `Account locked. Please wait ${waitMins} minute(s).`,
      });
    }

    const hashedInput = hashUserOtp(cleanTarget, cleanOtp);
    const record = await prisma.partnerOtp.findFirst({
      where: {
        phone: cleanTarget,
        otp: hashedInput,
        expiresAt: { gt: new Date() },
      },
    });

    if (!record) {
      const cur = (failedAuthOtpAttempts.get(cleanTarget)?.count || 0) + 1;
      if (cur >= 5) {
        await prisma.partnerOtp.deleteMany({ where: { phone: cleanTarget } }).catch(() => {});
        failedAuthOtpAttempts.set(cleanTarget, { count: 0, lockedUntil: Date.now() + 15 * 60 * 1000 });
        return res.status(429).json({
          success: false,
          error: 'Too many incorrect attempts. Account locked for 15 minutes.',
        });
      }
      failedAuthOtpAttempts.set(cleanTarget, { count: cur, lockedUntil: 0 });
      return res.status(400).json({
        success: false,
        error: `Invalid or expired OTP code. ${5 - cur} attempt(s) remaining.`,
      });
    }

    failedAuthOtpAttempts.delete(cleanTarget);
    await prisma.partnerOtp.update({ where: { id: record.id }, data: { verified: true } });

    return res.json({
      success: true,
      message: 'OTP verified successfully.',
    });
  } catch (error: any) {
    console.error('verifyAuthOtp error:', error);
    return res.status(500).json({ success: false, error: 'OTP verification failed.' });
  }
};

/**
 * POST /api/v1/auth/reset-password
 * Requires verified OTP or OTP code in payload
 */
export const resetPassword = async (req: Request, res: Response) => {
  try {
    const { phoneOrEmail, newPassword, otp } = req.body;
    if (!phoneOrEmail || !newPassword) {
      return res.status(400).json({ success: false, error: 'Phone/Email and new password are required.' });
    }

    if (String(newPassword).trim().length < 6) {
      return res.status(400).json({ success: false, error: 'New password must be at least 6 characters long.' });
    }

    const cleanInput = String(phoneOrEmail).trim().toLowerCase();
    const cleanPhone = cleanInput.replace(/\D/g, '');

    if (!otp || String(otp).trim().length < 4) {
      return res.status(400).json({ success: false, error: 'Valid OTP verification code is required to reset password.' });
    }

    const hashedInput = hashUserOtp(cleanInput, String(otp).trim());
    const otpRecord = await prisma.partnerOtp.findFirst({
      where: {
        phone: cleanInput,
        otp: hashedInput,
        expiresAt: { gt: new Date() },
      },
    });

    if (!otpRecord) {
      return res.status(400).json({ success: false, error: 'Invalid or expired OTP. Please request a fresh verification code.' });
    }

    // Invalidate used OTP unconditionally
    await prisma.partnerOtp.deleteMany({ where: { phone: cleanInput } }).catch(() => {});

    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { email: { equals: cleanInput, mode: 'insensitive' } },
          ...(cleanPhone.length >= 10 ? [{ phone: { contains: cleanPhone.slice(-10) } }] : []),
        ],
      },
    });

    if (user) {
      const salt = await bcrypt.genSalt(12);
      const newHash = await bcrypt.hash(newPassword, salt);
      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: newHash },
      });

      return res.status(200).json({
        success: true,
        message: 'Password reset successfully! You can now log in with your new password.',
      });
    }

    // Check Partner
    const partner = await prisma.partner.findFirst({
      where: {
        OR: [
          { email: { equals: cleanInput, mode: 'insensitive' } },
          ...(cleanPhone.length >= 10 ? [{ phone: { contains: cleanPhone.slice(-10) } }] : []),
        ],
      },
    });

    if (partner) {
      const salt = await bcrypt.genSalt(12);
      const newHash = await bcrypt.hash(newPassword, salt);
      await prisma.partner.update({
        where: { id: partner.id },
        data: { passwordHash: newHash },
      });

      return res.status(200).json({
        success: true,
        message: 'Partner password reset successfully! You can now log in.',
      });
    }

    return res.status(404).json({ success: false, error: 'No account found with this phone number or email.' });
  } catch (error: any) {
    console.error('resetPassword error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Password reset failed' });
  }
};

/**
 * POST /api/v1/auth/login-otp
 * Passwordless direct sign-in via verified OTP
 */
export const loginWithOtp = async (req: Request, res: Response) => {
  try {
    const { phoneOrEmail, otp } = req.body;
    if (!phoneOrEmail || !otp) {
      return res.status(400).json({ success: false, error: 'Phone/Email and OTP are required.' });
    }

    const cleanInput = String(phoneOrEmail).trim().toLowerCase();
    const cleanPhone = cleanInput.replace(/\D/g, '');

    const lockInfo = failedAuthOtpAttempts.get(cleanInput);
    if (lockInfo && lockInfo.lockedUntil > Date.now()) {
      const waitMins = Math.ceil((lockInfo.lockedUntil - Date.now()) / (60 * 1000));
      return res.status(429).json({
        success: false,
        error: `Account locked. Please wait ${waitMins} minute(s).`,
      });
    }

    const hashedInput = hashUserOtp(cleanInput, String(otp).trim());
    const otpRecord = await prisma.partnerOtp.findFirst({
      where: {
        phone: cleanInput,
        otp: hashedInput,
        expiresAt: { gt: new Date() },
      },
    });

    if (!otpRecord) {
      const cur = (failedAuthOtpAttempts.get(cleanInput)?.count || 0) + 1;
      if (cur >= 5) {
        await prisma.partnerOtp.deleteMany({ where: { phone: cleanInput } }).catch(() => {});
        failedAuthOtpAttempts.set(cleanInput, { count: 0, lockedUntil: Date.now() + 15 * 60 * 1000 });
        return res.status(429).json({
          success: false,
          error: 'Too many incorrect attempts. Account locked for 15 minutes.',
        });
      }
      failedAuthOtpAttempts.set(cleanInput, { count: cur, lockedUntil: 0 });
      return res.status(400).json({
        success: false,
        error: `Invalid or expired OTP code. ${5 - cur} attempt(s) remaining.`,
      });
    }

    failedAuthOtpAttempts.delete(cleanInput);
    await prisma.partnerOtp.deleteMany({ where: { phone: cleanInput } }).catch(() => {});

    // Check Partner first
    const partner = await prisma.partner.findFirst({
      where: {
        OR: [
          { email: { equals: cleanInput, mode: 'insensitive' } },
          ...(cleanPhone.length >= 10 ? [{ phone: { contains: cleanPhone.slice(-10) } }] : []),
        ],
      },
    });

    if (partner) {
      if (partner.status === 'REJECTED' || partner.status === 'SUSPENDED') {
        return res.status(403).json({
          success: false,
          error: `Partner account is ${partner.status.toLowerCase()}. Please contact support.`,
        });
      }
      const token = generateTokenAndSetCookie(res, { id: partner.id, role: 'PARTNER', email: partner.email });
      return res.status(200).json({
        success: true,
        token,
        user: {
          id: partner.id,
          name: partner.name,
          businessName: partner.businessName,
          email: partner.email,
          role: 'PARTNER',
          hlpId: partner.hlpId,
        },
      });
    }

    // Check User
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { email: { equals: cleanInput, mode: 'insensitive' } },
          ...(cleanPhone.length >= 10 ? [{ phone: { contains: cleanPhone.slice(-10) } }] : []),
        ],
      },
    });

    if (user) {
      const userRole = user.role || 'USER';
      const token = generateTokenAndSetCookie(res, { id: user.id, role: userRole, email: user.email });
      return res.status(200).json({
        success: true,
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          role: userRole,
        },
      });
    }

    return res.status(404).json({ success: false, error: 'No account found with this phone number or email.' });
  } catch (error: any) {
    console.error('loginWithOtp error:', error);
    return res.status(500).json({ success: false, error: 'OTP login failed. Please try again.' });
  }
};
