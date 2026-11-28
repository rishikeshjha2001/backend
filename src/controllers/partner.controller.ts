import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { razorpayClient, verifyPaymentSignature } from '../services/razorpay.service';
import { logAdminActivity } from './adminActivity.controller';
import { processUploadedImages } from '../services/imageStorage.service';
import { resolveEntityBookingMode, PARTNER_COMMISSION_PERCENT, calculateCancellationRefund } from '../services/pricing.service';
import { roundCurrency, toRupees } from '../utils/money';
import { sendSafeError } from '../utils/prismaErrors';

import crypto from 'crypto';
import { getJwtSecret } from '../config/jwt';
import { verifyFirebaseIdToken } from '../services/firebaseAuth.service';

// Helper to set secure HTTP-only cookie for partner sessions
const setPartnerTokenCookie = (res: Response, token: string) => {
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

  res.cookie('accessToken', token, {
    httpOnly: true,
    secure: useProdCrossDomainCookie,
    sameSite: useProdCrossDomainCookie ? 'none' : 'lax',
    domain: isHappylokamHost && useProdCrossDomainCookie ? '.happylokam.com' : undefined,
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    path: '/',
  });
};

// In-memory brute force protection tracking failed OTP verification attempts per phone
const failedOtpAttempts = new Map<string, { count: number; lockedUntil: number }>();

// ==========================================
// PARTNER AUTH
// ==========================================

/**
 * POST /api/v1/partners/register
 * Multi-step partner registration with referral code support
 */
export const registerPartner = async (req: Request, res: Response) => {
  try {
    const {
      name,
      email,
      password,
      phone,
      businessName,
      categories,
      location,
      city,
      ownerName,
      gstNumber,
      panNumber,
      referredByCode,
    } = req.body;

    if (!name || !email || !password || !phone || !businessName) {
      return res.status(400).json({
        success: false,
        error: 'Name, email, password, phone, and business name are required.',
      });
    }

    // Check if partner already exists
    const existing = await prisma.partner.findUnique({
      where: { email: email.toLowerCase().trim() },
    });
    if (existing) {
      return res.status(409).json({
        success: false,
        error: 'A partner with this email already exists.',
      });
    }

    // Check phone uniqueness
    const existingPhone = await prisma.partner.findFirst({
      where: { phone: phone.trim() },
    });
    if (existingPhone) {
      return res.status(409).json({
        success: false,
        error: 'A partner with this phone number already exists.',
      });
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, 12);

    // Generate unique HLP ID
    const count = await prisma.partner.count();
    const hlpId = `HLP-${String(count + 1001).padStart(6, '0')}`;

    // Generate unique referral code for this partner
    const cleanBusiness = businessName.replace(/[^a-zA-Z0-9]/g, '').substring(0, 4).toUpperCase();
    const randomSuffix = Math.random().toString(36).substring(2, 6).toUpperCase();
    const referralCode = `HLP-${cleanBusiness || 'PRO'}-${randomSuffix}`;

    // Verify referrer if code supplied
    let validReferrerCode: string | null = null;
    let referrerPartner: any = null;
    if (referredByCode && typeof referredByCode === 'string' && referredByCode.trim().length > 0) {
      referrerPartner = await prisma.partner.findFirst({
        where: { referralCode: referredByCode.trim().toUpperCase() },
      });
      if (referrerPartner) {
        validReferrerCode = referrerPartner.referralCode;
      }
    }

    const partner = await prisma.partner.create({
      data: {
        hlpId,
        name,
        email: email.toLowerCase().trim(),
        passwordHash,
        phone: phone.trim(),
        businessName,
        categories: Array.isArray(categories) ? categories : [],
        location: location || city || '',
        ownerName: ownerName || name,
        gstNumber: gstNumber || null,
        panNumber: panNumber || null,
        referralCode,
        referredByCode: validReferrerCode,
        walletBalance: 0,
        status: 'PENDING', // Needs admin approval
        isVerified: false,
      },
    });

    // If referred by another partner, record pending referral and notify referrer
    if (referrerPartner) {
      try {
        const REFERRAL_BONUS = 500; // Rs. 500 referral reward (credited upon admin verification)
        const refNotif = await prisma.notification.create({
          data: {
            title: '🎁 Referral Registration Received!',
            message: `${partner.businessName} registered with your referral code! Your ₹${REFERRAL_BONUS} bonus will be credited once their account is verified by our team.`,
            targetRole: 'PARTNER',
            type: 'IN_APP',
          },
        });
        await prisma.partnerNotification.create({
          data: {
            partnerId: referrerPartner.id,
            notificationId: refNotif.id,
          },
        });
      } catch (refErr) {
        console.error('Referral reward processing error:', refErr);
      }
    }

    // Generate JWT and set HTTP-only cookie
    const token = jwt.sign(
      { id: partner.id, role: 'PARTNER', email: partner.email },
      getJwtSecret(),
      { expiresIn: '30d' }
    );
    setPartnerTokenCookie(res, token);
    setPartnerTokenCookie(res, token);

    return res.status(201).json({
      success: true,
      message: 'Registration successful! Your account is pending verification by HappyLokam Support.',
      data: {
        id: partner.id,
        hlpId: partner.hlpId,
        name: partner.name,
        email: partner.email,
        phone: partner.phone,
        businessName: partner.businessName,
        categories: partner.categories,
        location: partner.location,
        referralCode: partner.referralCode,
        status: partner.status,
        isVerified: partner.isVerified,
        subscriptionStatus: partner.subscriptionStatus,
        walletBalance: partner.walletBalance,
        token,
      },
    });
  } catch (error: any) {
    console.error('Partner register error:', error);
    return res.status(500).json({ success: false, error: 'Registration failed. Please try again.' });
  }
};

/**
 * POST /api/v1/partners/login
 */
export const loginPartner = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }

    const partner = await prisma.partner.findUnique({
      where: { email: email.toLowerCase().trim() },
    });
    if (!partner) {
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    if (partner.status === 'REJECTED') {
      return res.status(403).json({ success: false, error: 'Your partner application has been rejected. Contact support.' });
    }

    if (partner.status === 'SUSPENDED') {
      return res.status(403).json({ success: false, error: 'Your account is suspended. Contact support.' });
    }

    const isValid = await bcrypt.compare(password, partner.passwordHash);
    if (!isValid) {
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    const token = jwt.sign(
      { id: partner.id, role: 'PARTNER', email: partner.email },
      getJwtSecret(),
      { expiresIn: '30d' }
    );
    setPartnerTokenCookie(res, token);

    return res.json({
      success: true,
      message: 'Login successful',
      data: {
        id: partner.id,
        hlpId: partner.hlpId,
        name: partner.name,
        email: partner.email,
        phone: partner.phone,
        businessName: partner.businessName,
        categories: partner.categories,
        location: partner.location,
        status: partner.status,
        isVerified: partner.isVerified,
        subscriptionStatus: partner.subscriptionStatus,
        subscriptionEnd: partner.subscriptionEnd,
        ownerName: partner.ownerName,
        gstNumber: partner.gstNumber,
        panNumber: partner.panNumber,
        bankAccount: partner.bankAccount,
        bankIfsc: partner.bankIfsc,
        walletBalance: partner.walletBalance,
        referralCode: partner.referralCode,
        token,
      },
    });
  } catch (error: any) {
    console.error('Partner login error:', error);
    return res.status(500).json({ success: false, error: 'Login failed.' });
  }
};

/**
 * GET /api/v1/partners/me
 */
export const getPartnerProfile = async (req: Request, res: Response) => {
  try {
    const partner = await prisma.partner.findUnique({
      where: { id: req.user!.id },
      include: {
        services: { orderBy: { createdAt: 'desc' } },
        _count: { select: { bookings: true, services: true, venues: true } },
      },
    });

    if (!partner) {
      return res.status(404).json({ success: false, error: 'Partner not found.' });
    }

    return res.json({
      success: true,
      data: {
        id: partner.id,
        hlpId: partner.hlpId,
        name: partner.name,
        email: partner.email,
        phone: partner.phone,
        businessName: partner.businessName,
        categories: partner.categories,
        location: partner.location,
        status: partner.status,
        isVerified: partner.isVerified,
        ownerName: partner.ownerName,
        gstNumber: partner.gstNumber,
        panNumber: partner.panNumber,
        bankAccount: partner.bankAccount ? `****${partner.bankAccount.slice(-4)}` : null,
        bankIfsc: partner.bankIfsc,
        walletBalance: partner.walletBalance,
        referralCode: partner.referralCode,
        referredByCode: partner.referredByCode,
        subscriptionStatus: partner.subscriptionStatus,
        subscriptionEnd: partner.subscriptionEnd,
        servicesCount: partner._count.services,
        bookingsCount: partner._count.bookings,
        venuesCount: partner._count.venues,
        services: partner.services,
        createdAt: partner.createdAt,
      },
    });
  } catch (error: any) {
    console.error('Get partner profile error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch profile.' });
  }
};

/**
 * PUT /api/v1/partners/update-profile
 */
export const updatePartnerProfile = async (req: Request, res: Response) => {
  try {
    const { name, phone, businessName, categories, location, ownerName, gstNumber, panNumber, bankAccount, bankIfsc } = req.body;

    const safeBankAccount = bankAccount && !String(bankAccount).includes('*') ? String(bankAccount).trim() : undefined;

    const updated = await prisma.partner.update({
      where: { id: req.user!.id },
      data: {
        ...(name && { name }),
        ...(phone && { phone }),
        ...(businessName && { businessName }),
        ...(categories && { categories }),
        ...(location && { location }),
        ...(ownerName && { ownerName }),
        ...(gstNumber !== undefined && { gstNumber: gstNumber || null }),
        ...(panNumber !== undefined && { panNumber: panNumber || null }),
        ...(safeBankAccount !== undefined && { bankAccount: safeBankAccount }),
        ...(bankIfsc !== undefined && { bankIfsc: bankIfsc || null }),
      },
    });

    const maskedData = {
      ...updated,
      bankAccount: updated.bankAccount ? `****${updated.bankAccount.slice(-4)}` : null,
    };

    return res.json({
      success: true,
      message: 'Profile updated successfully.',
      data: maskedData,
    });
  } catch (error: any) {
    console.error('Update partner profile error:', error);
    return res.status(500).json({ success: false, error: 'Failed to update profile.' });
  }
};

/**
 * POST /api/v1/partners/logout
 */
export const logoutPartner = async (_req: Request, res: Response) => {
  return res.json({ success: true, message: 'Logged out successfully.' });
};

// ==========================================
// PHONE OTP VERIFICATION (Hashed, Rate-Limited & Secure)
// ==========================================

const hashOtp = (phone: string, otp: string): string => {
  const salt = process.env.OTP_SALT || 'happylokam_otp_security_salt_2026';
  return crypto.createHash('sha256').update(`${phone.trim()}:${otp.trim()}:${salt}`).digest('hex');
};

/**
 * POST /api/v1/partners/send-otp
 * Rate-limited: max 1 request per 60 seconds, max 5 requests per hour.
 * Stores cryptographically hashed OTP with 5-minute expiration.
 */
export const sendOtp = async (req: Request, res: Response) => {
  try {
    const { phone } = req.body;
    if (!phone || typeof phone !== 'string' || phone.replace(/\D/g, '').length < 10) {
      return res.status(400).json({ success: false, error: 'Valid 10-digit phone number is required.' });
    }

    const cleanPhone = phone.trim();

    // Check if phone number is locked out due to excessive failed attempts
    const lockInfo = failedOtpAttempts.get(cleanPhone);
    if (lockInfo && lockInfo.lockedUntil > Date.now()) {
      const waitMins = Math.ceil((lockInfo.lockedUntil - Date.now()) / (60 * 1000));
      return res.status(429).json({
        success: false,
        error: `Account temporarily locked due to excessive failed attempts. Please try again after ${waitMins} minute(s).`,
      });
    }

    // 1. Strict Cooldown: 60 seconds between OTP requests
    const recentOtp = await prisma.partnerOtp.findFirst({
      where: {
        phone: cleanPhone,
        createdAt: { gte: new Date(Date.now() - 60 * 1000) },
      },
    });
    if (recentOtp) {
      return res.status(429).json({
        success: false,
        error: 'Please wait 60 seconds before requesting a new OTP verification code.',
      });
    }

    // 2. Hourly Rate Limit: max 5 OTP requests per hour per phone
    const hourlyCount = await prisma.partnerOtp.count({
      where: {
        phone: cleanPhone,
        createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      },
    });
    if (hourlyCount >= 5) {
      return res.status(429).json({
        success: false,
        error: 'Too many OTP requests for this phone number. Please try again after 1 hour.',
      });
    }

    // 3. Cryptographically secure 6-digit OTP
    const otp = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes expiration
    const hashedOtp = hashOtp(cleanPhone, otp);

    // Delete existing unverified OTPs for this number
    await prisma.partnerOtp.deleteMany({ where: { phone: cleanPhone } });

    // Store HASHED OTP (never plaintext)
    await prisma.partnerOtp.create({
      data: {
        phone: cleanPhone,
        otp: hashedOtp,
        expiresAt,
        purpose: 'PHONE_VERIFY',
      },
    });

    // Masked logging for production audit trails (never log raw OTP)
    const maskedPhone = cleanPhone.slice(-4).padStart(cleanPhone.length, '*');
    console.log(`[AUTH AUDIT] OTP generated for phone ${maskedPhone}, expires in 5 minutes.`);

    return res.json({
      success: true,
      message: 'OTP sent successfully. Code valid for 5 minutes.',
      // Only expose OTP in test mode with explicit flag
      ...(process.env.NODE_ENV === 'test' && process.env.ALLOW_MOCK_AUTH === 'true' && { otp }),
    });
  } catch (error: any) {
    console.error('Send OTP error:', error);
    return res.status(500).json({ success: false, error: 'Failed to send OTP.' });
  }
};

/**
 * POST /api/v1/partners/verify-otp
 * Validates hashed OTP, enforces max 5 failed attempts before lockout, and marks phone verified
 */
export const verifyOtp = async (req: Request, res: Response) => {
  try {
    const { phone, otp } = req.body;
    if (!phone || !otp) {
      return res.status(400).json({ success: false, error: 'Phone and OTP are required.' });
    }

    const cleanPhone = String(phone).trim();
    const cleanOtp = String(otp).trim();

    // Check if phone is locked out due to previous failed attempts
    const lockInfo = failedOtpAttempts.get(cleanPhone);
    if (lockInfo && lockInfo.lockedUntil > Date.now()) {
      const waitMins = Math.ceil((lockInfo.lockedUntil - Date.now()) / (60 * 1000));
      return res.status(429).json({
        success: false,
        error: `Account temporarily locked due to excessive failed attempts. Please try again after ${waitMins} minute(s).`,
      });
    }

    const hashedInput = hashOtp(cleanPhone, cleanOtp);

    // Match hashed OTP record that is unverified and unexpired
    const record = await prisma.partnerOtp.findFirst({
      where: {
        phone: cleanPhone,
        otp: hashedInput,
        verified: false,
        expiresAt: { gte: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!record) {
      const currentAttempts = (failedOtpAttempts.get(cleanPhone)?.count || 0) + 1;
      if (currentAttempts >= 5) {
        // Invalidate active OTPs and lock for 15 minutes
        await prisma.partnerOtp.deleteMany({ where: { phone: cleanPhone } }).catch(() => {});
        failedOtpAttempts.set(cleanPhone, { count: 0, lockedUntil: Date.now() + 15 * 60 * 1000 });
        return res.status(429).json({
          success: false,
          error: 'Too many incorrect attempts. OTP code invalidated. Account locked for 15 minutes.',
        });
      }

      failedOtpAttempts.set(cleanPhone, { count: currentAttempts, lockedUntil: 0 });
      return res.status(400).json({
        success: false,
        error: `Invalid or expired OTP code. ${5 - currentAttempts} attempt(s) remaining.`,
      });
    }

    // Success: clear attempt tracking
    failedOtpAttempts.delete(cleanPhone);

    // Mark as verified immediately to prevent reuse
    await prisma.partnerOtp.update({ where: { id: record.id }, data: { verified: true } });

    if (req.user?.id) {
      await prisma.partner.update({
        where: { id: req.user.id },
        data: { phone: cleanPhone, isVerified: true },
      });
    }

    return res.json({ success: true, message: 'Phone verified successfully.' });
  } catch (error: any) {
    console.error('Verify OTP error:', error);
    return res.status(500).json({ success: false, error: 'OTP verification failed.' });
  }
};

/**
 * POST /api/v1/partners/google-auth
 * Cryptographically verifies Google/Firebase ID token before issuing partner session
 */
export const googleAuth = async (req: Request, res: Response) => {
  try {
    const { idToken, name: clientName } = req.body;
    const rawToken = idToken || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : null);

    if (!rawToken || typeof rawToken !== 'string') {
      return res.status(401).json({
        success: false,
        error: 'Cryptographically signed Google/Firebase ID token is required.',
      });
    }

    // Verify token against Google's public keys
    let verifiedUser;
    try {
      verifiedUser = await verifyFirebaseIdToken(rawToken);
    } catch (verifyErr: any) {
      return res.status(401).json({
        success: false,
        error: `Google authentication failed: ${verifyErr.message || 'Invalid token.'}`,
      });
    }

    const verifiedEmail = verifiedUser.email;
    if (!verifiedEmail) {
      return res.status(400).json({ success: false, error: 'Token does not contain a verified email address.' });
    }

    let partner = await prisma.partner.findUnique({
      where: { email: verifiedEmail.toLowerCase().trim() },
    });

    if (partner) {
      const token = jwt.sign(
        { id: partner.id, role: 'PARTNER', email: partner.email },
        getJwtSecret(),
        { expiresIn: '30d' }
      );
      setPartnerTokenCookie(res, token);
      return res.json({
        success: true,
        message: 'Login successful',
        isNewUser: false,
        data: { ...partner, passwordHash: undefined, token },
      });
    }

    // If partner doesn't exist, create initial partner record with verified email
    const count = await prisma.partner.count();
    const hlpId = `HLP-${String(count + 1001).padStart(6, '0')}`;
    const passwordHash = await bcrypt.hash(`google_${verifiedUser.uid}_${Date.now()}`, 12);
    const partnerName = verifiedUser.name || clientName || verifiedEmail.split('@')[0];
    const cleanBusiness = partnerName.replace(/[^a-zA-Z0-9]/g, '').substring(0, 4).toUpperCase();
    const referralCode = `HLP-${cleanBusiness || 'PRO'}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

    partner = await prisma.partner.create({
      data: {
        hlpId,
        name: partnerName,
        email: verifiedEmail.toLowerCase().trim(),
        passwordHash,
        phone: verifiedUser.phone || '',
        businessName: partnerName,
        categories: [],
        location: '',
        referralCode,
        walletBalance: 0,
        status: 'PENDING',
        isVerified: false,
      },
    });

    const token = jwt.sign(
      { id: partner.id, role: 'PARTNER', email: partner.email },
      getJwtSecret(),
      { expiresIn: '30d' }
    );
    setPartnerTokenCookie(res, token);

    return res.status(201).json({
      success: true,
      message: 'Google sign-in successful. Please complete your business profile.',
      isNewUser: true,
      data: { ...partner, passwordHash: undefined, token },
    });
  } catch (error: any) {
    console.error('Google auth error:', error);
    return res.status(500).json({ success: false, error: 'Google authentication failed.' });
  }
};

// ==========================================
// PARTNER REFERRAL SYSTEM
// ==========================================

/**
 * GET /api/v1/partners/referrals
 * Returns partner's referral code, statistics, and list of referred partners
 */
export const getPartnerReferrals = async (req: Request, res: Response) => {
  try {
    const partnerId = req.user!.id;
    const partner = await prisma.partner.findUnique({
      where: { id: partnerId },
      select: {
        id: true,
        hlpId: true,
        businessName: true,
        referralCode: true,
        walletBalance: true,
      },
    });

    if (!partner) {
      return res.status(404).json({ success: false, error: 'Partner not found.' });
    }

    // If partner doesn't have a referral code, generate one
    let code = partner.referralCode;
    if (!code) {
      const cleanBusiness = partner.businessName.replace(/[^a-zA-Z0-9]/g, '').substring(0, 4).toUpperCase();
      code = `HLP-${cleanBusiness || 'PRO'}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
      await prisma.partner.update({
        where: { id: partnerId },
        data: { referralCode: code },
      });
    }

    // Find all partners who joined using this partner's code
    const referredPartners = await prisma.partner.findMany({
      where: {
        OR: [
          { referredByCode: code },
          { referredByCode: partner.hlpId },
        ],
      },
      select: {
        id: true,
        hlpId: true,
        businessName: true,
        name: true,
        categories: true,
        status: true,
        isVerified: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    // Find all customer bookings made using this referral code
    const referralBookings = await prisma.booking.findMany({
      where: {
        OR: [
          { referralCodeUsed: code },
          { referralCodeUsed: partner.hlpId },
        ],
      },
      select: {
        id: true,
        totalAmount: true,
        status: true,
        createdAt: true,
        user: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const totalReferred = referredPartners.length;
    const activeReferred = referredPartners.filter((p) => p.status === 'VERIFIED' || p.isVerified).length;
    const referralBonusEarned = activeReferred * 500; // Rs. 500 per verified referred partner
    const bookingRevenueGenerated = referralBookings.reduce((sum, b) => sum + (b.totalAmount || 0), 0);

    return res.json({
      success: true,
      data: {
        referralCode: code,
        referralLink: `https://happylokam.com/partner/signup?ref=${code}`,
        customerReferralLink: `https://happylokam.com/register?ref=${code}`,
        qrCodeUrl: `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(`https://happylokam.com/partner/signup?ref=${code}`)}`,
        rewardPerReferral: 500,
        currency: 'INR',
        walletBalance: partner.walletBalance || 0,
        totalReferred,
        activeReferred,
        referralBonusEarned,
        totalBookingsViaCode: referralBookings.length,
        bookingRevenueGenerated,
        referredPartners: referredPartners.map(p => ({
          id: p.id,
          name: p.businessName || p.name,
          category: p.categories?.[0] || 'Celebration Vendor',
          joinedDate: new Date(p.createdAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
          status: p.isVerified || p.status === 'VERIFIED' ? 'VERIFIED' : 'PENDING',
          reward: 500,
        })),
        referralBookings: referralBookings.map(b => ({
          id: b.id,
          customerName: b.user?.name || 'Customer',
          amount: b.totalAmount,
          status: b.status,
          date: new Date(b.createdAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
        })),
      },
    });
  } catch (error: any) {
    console.error('Get partner referrals error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch referral details.' });
  }
};

/**
 * GET /api/v1/partners/referrals/validate/:code
 * Public endpoint to check if referral code is valid during registration
 */
export const validateReferralCode = async (req: Request, res: Response) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!code) {
      return res.status(400).json({ success: false, error: 'Referral code is required.' });
    }

    const partner = await prisma.partner.findFirst({
      where: { referralCode: code },
      select: { businessName: true, hlpId: true },
    });

    if (!partner) {
      return res.status(404).json({ success: false, valid: false, error: 'Invalid referral code.' });
    }

    return res.json({
      success: true,
      valid: true,
      message: `Referred by ${partner.businessName} (${partner.hlpId})`,
      data: { businessName: partner.businessName },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: 'Failed to validate referral code.' });
  }
};

// ==========================================
// PARTNER SERVICES CRUD
// ==========================================

/**
 * GET /api/v1/partners/services
 * Returns both PartnerService and Venue records belonging to the partner.
 */
export const getPartnerServices = async (req: Request, res: Response) => {
  try {
    const partnerId = req.user!.id;
    const [services, venues] = await Promise.all([
      prisma.partnerService.findMany({
        where: { partnerId },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.venue.findMany({
        where: { partnerId },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const normalizedServices = services.map((s) => {
      const cfg = resolveEntityBookingMode(s);
      return {
        ...s,
        venueBookingMode: cfg.venueBookingMode,
        hallIncludedWithPlates: cfg.hallIncludedWithPlates,
      };
    });

    const normalizedVenues = venues.map((v) => {
      const cfg = resolveEntityBookingMode(v);
      return {
        id: v.id,
        partnerId: v.partnerId,
        name: v.name,
        description: v.description,
        category: 'VENUE',
        subCategory: v.subCategory,
        pricing: v.price,
        pricingUnit: cfg.venueBookingMode === 'PER_PLATE' ? 'PER_PLATE' : 'PER_EVENT',
        capacity: v.maxGuests,
        minGuests: (v.amenitiesPolicy as any)?.minGuests || 50,
        maxGuests: v.maxGuests,
        pricePerPlate: v.pricePerPlate || v.pricePerPlateVeg || null,
        pricePerPlateVeg: v.pricePerPlateVeg || v.pricePerPlate || null,
        pricePerPlateNonVeg: v.pricePerPlateNonVeg || null,
        baseHallPrice: v.baseHallPrice ?? v.price ?? 0,
        venueBookingMode: cfg.venueBookingMode,
        hallIncludedWithPlates: cfg.hallIncludedWithPlates,
        images: Array.isArray(v.images) ? v.images : [],
        features: Array.isArray((v.amenitiesPolicy as any)?.features) ? (v.amenitiesPolicy as any).features : [],
        tags: Array.isArray(v.tags) ? v.tags : [],
        location: (v.amenitiesPolicy as any)?.fullAddress || v.city,
        city: v.city,
        mapUrl: v.mapUrl,
        latitude: v.latitude,
        longitude: v.longitude,
        supportedCelebrations: v.supportedCelebrations || [],
        celebrationPricing: v.celebrationPricing,
        amenitiesPolicy: v.amenitiesPolicy,
        addOnServices: v.addOnServices,
        customServices: v.customServices,
        packages: v.packages,
        status: v.status === 'Active' ? 'APPROVED' : v.status,
        isActive: v.status !== 'INACTIVE' && v.status !== 'REJECTED' && v.status !== 'SUSPENDED',
        rating: 4.9,
        totalBookings: 0,
        createdAt: v.createdAt,
        entityType: 'VENUE',
      };
    });

    const combined = [...normalizedServices, ...normalizedVenues].sort(
      (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    return res.json({ success: true, data: combined, count: combined.length });
  } catch (error) {
    console.error('Get services error:', error);
    return sendSafeError(res, error, 'Failed to fetch services.');
  }
};

/**
 * GET /api/v1/partners/services/:id
 */
export const getPartnerServiceById = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const partnerId = req.user!.id;

    const svc = await prisma.partnerService.findFirst({ where: { id, partnerId } });
    if (svc) {
      const cfg = resolveEntityBookingMode(svc);
      return res.json({
        success: true,
        data: { ...svc, venueBookingMode: cfg.venueBookingMode, hallIncludedWithPlates: cfg.hallIncludedWithPlates },
      });
    }

    const venue = await prisma.venue.findFirst({ where: { id, partnerId } });
    if (venue) {
      const cfg = resolveEntityBookingMode(venue);
      return res.json({
        success: true,
        data: {
          ...venue,
          category: 'VENUE',
          pricing: venue.price,
          pricingUnit: cfg.venueBookingMode === 'PER_PLATE' ? 'PER_PLATE' : 'PER_EVENT',
          capacity: venue.maxGuests,
          venueBookingMode: cfg.venueBookingMode,
          hallIncludedWithPlates: cfg.hallIncludedWithPlates,
          location: (venue.amenitiesPolicy as any)?.fullAddress || venue.city,
          status: venue.status === 'Active' ? 'APPROVED' : venue.status,
          isActive: venue.status !== 'INACTIVE' && venue.status !== 'REJECTED',
        },
      });
    }

    return res.status(404).json({ success: false, error: 'Service not found.' });
  } catch (error) {
    return sendSafeError(res, error, 'Failed to load service details.');
  }
};

const hasNumericInput = (val: any): boolean =>
  val !== undefined && val !== null && String(val).trim() !== '' && !isNaN(Number(val));

/**
 * POST /api/v1/partners/services
 */
export const addPartnerService = async (req: Request, res: Response) => {
  try {
    const { name, description, category, subCategory, pricing, pricingUnit, capacity, images, documents, features, tags, location, city } = req.body;

    if (!name || !description || !category || !hasNumericInput(pricing)) {
      return res.status(400).json({ success: false, error: 'Name, description, category, and valid pricing are required.' });
    }

    const partner = await prisma.partner.findUnique({ where: { id: req.user!.id } });
    if (!partner) {
      return res.status(404).json({ success: false, error: 'Partner not found.' });
    }

    const normalizedTags: string[] = Array.isArray(tags)
      ? tags.map((t: any) => String(t).trim()).filter(Boolean)
      : (typeof tags === 'string' ? tags.split(',').map((t) => t.trim()).filter(Boolean) : []);
    const normalizedFeatures: string[] = Array.isArray(features)
      ? features.map((f: any) => String(f).trim()).filter(Boolean)
      : (typeof features === 'string' ? features.split(',').map((f) => f.trim()).filter(Boolean) : []);

    const host = req.get('host') || 'happylokam.com';
    const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
    const cleanImages = Array.isArray(images) ? processUploadedImages(images, host, protocol) : [];

    const parsedVeg = hasNumericInput(req.body.pricePerPlateVeg)
      ? parseFloat(String(req.body.pricePerPlateVeg))
      : hasNumericInput(req.body.pricePerPlate)
        ? parseFloat(String(req.body.pricePerPlate))
        : null;
    const parsedNonVeg = hasNumericInput(req.body.pricePerPlateNonVeg) ? parseFloat(String(req.body.pricePerPlateNonVeg)) : null;
    const parsedHall = hasNumericInput(req.body.baseHallPrice) ? parseFloat(String(req.body.baseHallPrice)) : null;

    const service = await prisma.partnerService.create({
      data: {
        partnerId: req.user!.id,
        name: String(name).trim(),
        description: String(description).trim(),
        category: String(category).trim().toUpperCase(),
        subCategory: subCategory ? String(subCategory).trim() : null,
        pricing: parseFloat(String(pricing)),
        pricingUnit: pricingUnit || 'PER_EVENT',
        capacity: hasNumericInput(capacity) ? parseInt(String(capacity), 10) : null,
        minGuests: hasNumericInput(req.body.minGuests) ? Math.max(1, parseInt(String(req.body.minGuests), 10)) : 1,
        maxGuests: hasNumericInput(req.body.maxGuests) ? parseInt(String(req.body.maxGuests), 10) : 500,
        blackoutDates: Array.isArray(req.body.blackoutDates) ? req.body.blackoutDates : [],
        slotTimes: Array.isArray(req.body.slotTimes) ? req.body.slotTimes : [],
        advanceNoticeHours: hasNumericInput(req.body.advanceNoticeHours) ? parseInt(String(req.body.advanceNoticeHours), 10) : 24,
        autoAccept: req.body.autoAccept !== undefined ? Boolean(req.body.autoAccept) : true,
        pricePerPlate: parsedVeg,
        pricePerPlateVeg: parsedVeg,
        pricePerPlateNonVeg: parsedNonVeg,
        baseHallPrice: parsedHall,
        pricePerGuest: hasNumericInput(req.body.pricePerGuest) ? parseFloat(String(req.body.pricePerGuest)) : null,
        cancellationPolicy: req.body.cancellationPolicy || 'FLEXIBLE',
        images: cleanImages,
        documents: Array.isArray(documents) ? documents : [],
        features: normalizedFeatures,
        tags: normalizedTags,
        location: location || partner.location,
        city: city || partner.location,
        mapUrl: req.body.mapUrl || null,
        latitude: hasNumericInput(req.body.latitude) ? parseFloat(String(req.body.latitude)) : null,
        longitude: hasNumericInput(req.body.longitude) ? parseFloat(String(req.body.longitude)) : null,
        supportedCelebrations: Array.isArray(req.body.supportedCelebrations) ? req.body.supportedCelebrations : [],
        celebrationPricing: req.body.celebrationPricing ? req.body.celebrationPricing : null,
        amenitiesPolicy: req.body.amenitiesPolicy ? req.body.amenitiesPolicy : null,
        addOnServices: Array.isArray(req.body.addOnServices) ? req.body.addOnServices : null,
        customServices: Array.isArray(req.body.customServices) ? req.body.customServices : null,
        packages: Array.isArray(req.body.packages) ? req.body.packages : null,
        status: 'APPROVED',
        isActive: true,
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Service published and live on HappyLokam!',
      data: service,
    });
  } catch (error) {
    console.error('Add service error:', error);
    return sendSafeError(res, error, 'Failed to add service.');
  }
};

/**
 * PUT /api/v1/partners/services/:id
 */
export const updatePartnerService = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const host = req.get('host') || 'happylokam.com';
    const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
    const existing = await prisma.partnerService.findFirst({
      where: { id, partnerId: req.user!.id },
    });

    if (!existing) {
      const existingVenue = await prisma.venue.findFirst({ where: { id, partnerId: req.user!.id } });
      if (!existingVenue) {
        return res.status(404).json({ success: false, error: 'Service not found.' });
      }
      const { name, description, subCategory, pricing, capacity, images, tags, location, city, isActive } = req.body;
      const cleanImages = Array.isArray(images) ? processUploadedImages(images, host, protocol) : undefined;
      const normalizedTags = tags !== undefined
        ? (Array.isArray(tags) ? tags.map((t: any) => String(t).trim()).filter(Boolean) : String(tags).split(',').map((t) => t.trim()).filter(Boolean))
        : undefined;
      const prevPolicy = (existingVenue.amenitiesPolicy as any) || {};
      const updatedVenue = await prisma.venue.update({
        where: { id },
        data: {
          ...(name && { name: String(name).trim() }),
          ...(description !== undefined && { description: String(description).trim() }),
          ...(subCategory !== undefined && { subCategory: subCategory ? String(subCategory).trim() : null }),
          ...(hasNumericInput(pricing) && { price: parseFloat(String(pricing)) }),
          ...(hasNumericInput(req.body.maxGuests || capacity) && { maxGuests: parseInt(String(req.body.maxGuests || capacity), 10) }),
          ...(req.body.pricePerPlate !== undefined && { pricePerPlate: hasNumericInput(req.body.pricePerPlate) && Number(req.body.pricePerPlate) > 0 ? parseFloat(String(req.body.pricePerPlate)) : null }),
          ...(req.body.pricePerPlateVeg !== undefined && { pricePerPlateVeg: hasNumericInput(req.body.pricePerPlateVeg) && Number(req.body.pricePerPlateVeg) > 0 ? parseFloat(String(req.body.pricePerPlateVeg)) : null }),
          ...(req.body.pricePerPlateNonVeg !== undefined && { pricePerPlateNonVeg: hasNumericInput(req.body.pricePerPlateNonVeg) && Number(req.body.pricePerPlateNonVeg) > 0 ? parseFloat(String(req.body.pricePerPlateNonVeg)) : null }),
          ...(req.body.baseHallPrice !== undefined && { baseHallPrice: hasNumericInput(req.body.baseHallPrice) ? parseFloat(String(req.body.baseHallPrice)) : 0 }),
          ...(cleanImages !== undefined && { images: cleanImages }),
          ...(normalizedTags !== undefined && { tags: normalizedTags }),
          ...(city && { city: String(city).trim() }),
          ...(Array.isArray(req.body.supportedCelebrations) && { supportedCelebrations: req.body.supportedCelebrations }),
          ...(req.body.celebrationPricing !== undefined && { celebrationPricing: req.body.celebrationPricing }),
          ...(req.body.amenitiesPolicy !== undefined && {
            amenitiesPolicy: {
              ...prevPolicy,
              ...(typeof req.body.amenitiesPolicy === 'object' ? req.body.amenitiesPolicy : {}),
              ...(location ? { fullAddress: String(location).trim() } : {}),
            },
          }),
          ...(Array.isArray(req.body.addOnServices) && { addOnServices: req.body.addOnServices }),
          ...(Array.isArray(req.body.customServices) && { customServices: req.body.customServices }),
          ...(Array.isArray(req.body.packages) && { packages: req.body.packages }),
          ...(isActive !== undefined && { status: isActive ? 'Active' : 'INACTIVE' }),
        },
      });
      return res.json({ success: true, message: 'Venue updated successfully.', data: updatedVenue });
    }

    const { name, description, category, subCategory, pricing, pricingUnit, capacity, images, documents, features, tags, location, city, isActive, availability } = req.body;

    const normalizedTags = tags !== undefined
      ? (Array.isArray(tags) ? tags.map((t: any) => String(t).trim()).filter(Boolean) : String(tags).split(',').map((t) => t.trim()).filter(Boolean))
      : undefined;
    const normalizedFeatures = features !== undefined
      ? (Array.isArray(features) ? features.map((f: any) => String(f).trim()).filter(Boolean) : String(features).split(',').map((f) => f.trim()).filter(Boolean))
      : undefined;
    const cleanImages = images !== undefined && Array.isArray(images) ? processUploadedImages(images, host, protocol) : undefined;

    const updated = await prisma.partnerService.update({
      where: { id },
      data: {
        ...(name && { name: String(name).trim() }),
        ...(description !== undefined && { description: String(description).trim() }),
        ...(category && { category: String(category).trim().toUpperCase() }),
        ...(subCategory !== undefined && { subCategory: subCategory ? String(subCategory).trim() : null }),
        ...(hasNumericInput(pricing) && { pricing: parseFloat(String(pricing)) }),
        ...(pricingUnit && { pricingUnit }),
        ...(capacity !== undefined && { capacity: hasNumericInput(capacity) ? parseInt(String(capacity), 10) : null }),
        ...(req.body.minGuests !== undefined && hasNumericInput(req.body.minGuests) && { minGuests: Math.max(1, parseInt(String(req.body.minGuests), 10)) }),
        ...(req.body.maxGuests !== undefined && hasNumericInput(req.body.maxGuests) && { maxGuests: parseInt(String(req.body.maxGuests), 10) }),
        ...(Array.isArray(req.body.blackoutDates) && { blackoutDates: req.body.blackoutDates }),
        ...(Array.isArray(req.body.slotTimes) && { slotTimes: req.body.slotTimes }),
        ...(req.body.advanceNoticeHours !== undefined && hasNumericInput(req.body.advanceNoticeHours) && { advanceNoticeHours: parseInt(String(req.body.advanceNoticeHours), 10) }),
        ...(req.body.autoAccept !== undefined && { autoAccept: Boolean(req.body.autoAccept) }),
        ...(req.body.pricePerPlate !== undefined && {
          pricePerPlate: hasNumericInput(req.body.pricePerPlate) && Number(req.body.pricePerPlate) > 0
            ? parseFloat(String(req.body.pricePerPlate))
            : (hasNumericInput(req.body.pricePerPlateVeg) && Number(req.body.pricePerPlateVeg) > 0 ? parseFloat(String(req.body.pricePerPlateVeg)) : null),
        }),
        ...(req.body.pricePerPlateVeg !== undefined && {
          pricePerPlateVeg: hasNumericInput(req.body.pricePerPlateVeg) && Number(req.body.pricePerPlateVeg) > 0 ? parseFloat(String(req.body.pricePerPlateVeg)) : null,
        }),
        ...(req.body.pricePerPlateNonVeg !== undefined && {
          pricePerPlateNonVeg: hasNumericInput(req.body.pricePerPlateNonVeg) && Number(req.body.pricePerPlateNonVeg) > 0 ? parseFloat(String(req.body.pricePerPlateNonVeg)) : null,
        }),
        ...(req.body.baseHallPrice !== undefined && {
          baseHallPrice: hasNumericInput(req.body.baseHallPrice) ? parseFloat(String(req.body.baseHallPrice)) : null,
        }),
        ...(req.body.pricePerGuest !== undefined && {
          pricePerGuest: hasNumericInput(req.body.pricePerGuest) ? parseFloat(String(req.body.pricePerGuest)) : null,
        }),
        ...(req.body.cancellationPolicy && { cancellationPolicy: req.body.cancellationPolicy }),
        ...(cleanImages !== undefined && { images: cleanImages }),
        ...(documents && { documents }),
        ...(normalizedFeatures !== undefined && { features: normalizedFeatures }),
        ...(normalizedTags !== undefined && { tags: normalizedTags }),
        ...(location && { location: String(location).trim() }),
        ...(city && { city: String(city).trim() }),
        ...(req.body.mapUrl !== undefined && { mapUrl: req.body.mapUrl ? String(req.body.mapUrl).trim() : null }),
        ...(req.body.latitude !== undefined && { latitude: hasNumericInput(req.body.latitude) ? parseFloat(String(req.body.latitude)) : null }),
        ...(req.body.longitude !== undefined && { longitude: hasNumericInput(req.body.longitude) ? parseFloat(String(req.body.longitude)) : null }),
        ...(Array.isArray(req.body.supportedCelebrations) && { supportedCelebrations: req.body.supportedCelebrations }),
        ...(req.body.celebrationPricing !== undefined && { celebrationPricing: req.body.celebrationPricing }),
        ...(req.body.amenitiesPolicy !== undefined && { amenitiesPolicy: req.body.amenitiesPolicy }),
        ...(Array.isArray(req.body.addOnServices) && { addOnServices: req.body.addOnServices }),
        ...(Array.isArray(req.body.customServices) && { customServices: req.body.customServices }),
        ...(Array.isArray(req.body.packages) && { packages: req.body.packages }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) }),
        ...(availability && { availability: String(availability).toUpperCase() }),
        status: existing.status === 'REJECTED' || existing.status === 'SUSPENDED' ? existing.status : 'APPROVED',
      },
    });

    logAdminActivity(
      'PARTNER_SERVICE_UPDATED',
      `Service Edited: ${updated.name}`,
      `Partner submitted updates for "${updated.name}".`,
      { serviceId: updated.id, partnerId: req.user!.id },
      'INFO'
    ).catch(() => {});

    return res.json({ success: true, message: 'Service updated successfully.', data: updated });
  } catch (error) {
    console.error('Update service error:', error);
    return sendSafeError(res, error, 'Failed to update service.');
  }
};

/**
 * DELETE /api/v1/partners/services/:id
 */
export const deletePartnerService = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const existing = await prisma.partnerService.findFirst({
      where: { id, partnerId: req.user!.id },
    });

    if (existing) {
      await prisma.partnerService.delete({ where: { id } });
      return res.json({ success: true, message: 'Service deleted.' });
    }

    const existingVenue = await prisma.venue.findFirst({
      where: { id, partnerId: req.user!.id },
    });
    if (existingVenue) {
      await prisma.venue.delete({ where: { id } });
      return res.json({ success: true, message: 'Venue deleted.' });
    }

    return res.status(404).json({ success: false, error: 'Service not found.' });
  } catch (error) {
    console.error('Delete service error:', error);
    return sendSafeError(res, error, 'Failed to delete service.');
  }
};

// ==========================================
// PARTNER BOOKINGS
// ==========================================

/**
 * GET /api/v1/partners/bookings
 */
export const getPartnerBookings = async (req: Request, res: Response) => {
  try {
    const status = req.query.status ? String(req.query.status) : undefined;
    const page = String(req.query.page || '1');
    const limit = String(req.query.limit || '50');
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const partnerId = req.user!.id;
    const where: any = {
      OR: [
        { partnerId },
        { venue: { partnerId } },
      ],
    };
    if (status && status !== 'ALL') {
      where.status = status;
    }

    const [bookings, sectionBookings, total] = await Promise.all([
      prisma.booking.findMany({
        where,
        include: {
          user: { select: { name: true } },
          venue: { select: { name: true, city: true, price: true } },
          payments: true,
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: parseInt(limit),
      }),
      prisma.customSectionBooking.findMany({
        where: {
          OR: [
            { partnerId },
            { item: { partnerId } },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: parseInt(limit),
        include: {
          item: {
            select: {
              title: true,
              location: true,
              itemType: true,
              price: true,
              section: { select: { title: true } },
            },
          },
        },
      }).catch(() => []),
      prisma.booking.count({ where }),
    ]);

    const serviceIds = Array.from(new Set(bookings.map((b) => b.serviceId).filter(Boolean) as string[]));
    const serviceMap = new Map<string, { name: string; city: string; cancellationPolicy: string }>();
    if (serviceIds.length > 0) {
      const svcs = await prisma.partnerService.findMany({
        where: { id: { in: serviceIds } },
        select: { id: true, name: true, city: true, cancellationPolicy: true },
      });
      svcs.forEach((s) => serviceMap.set(s.id, { name: s.name, city: s.city, cancellationPolicy: s.cancellationPolicy }));
    }

    const formattedVenue = bookings.map((b: any) => {
      const svc = b.serviceId ? serviceMap.get(b.serviceId) : null;
      const serviceName = b.venue?.name || svc?.name || 'Celebration Service';
      const grossEventValue = Number(b.baseAmount || b.fullAmount || b.totalAmount || 0);
      const commissionFee = roundCurrency((grossEventValue * PARTNER_COMMISSION_PERCENT) / 100);
      const netPartnerPayout = roundCurrency(Math.max(0, grossEventValue - commissionFee));

      return {
        id: b.id,
        ticketId: b.ticketId || b.id,
        ticketCode: b.ticketId || b.id,
        date: b.date,
        bookingDate: b.date,
        bookingTime: b.bookingTime || null,
        bookingDays: b.bookingDays || 1,
        bookingOption: b.bookingOption || (b.platesCount > 0 ? 'PER_PLATE' : b.venueId ? 'FULL_VENUE' : 'DEFAULT'),
        hallIncluded: Boolean(b.hallIncluded),
        guestCount: b.guestCount || 0,
        platesCount: b.platesCount || 0,
        vegPlatesCount: b.vegPlatesCount || 0,
        nonVegPlatesCount: b.nonVegPlatesCount || 0,
        menuType: b.menuType || 'VEG',
        celebrationType: b.celebrationType || null,
        selectedAddOns: b.selectedAddOns || [],
        checkInStatus: b.checkInStatus || 'PENDING',
        checkedInAt: b.checkedInAt || null,
        createdAt: b.createdAt,
        baseAmount: b.baseAmount,
        fullAmount: b.fullAmount || grossEventValue,
        totalAmount: b.totalAmount,
        paymentMode: b.paymentMode || 'FULL',
        balanceDue: b.balanceDue || 0,
        platformFee: b.platformFee || 0,
        taxAmount: b.taxAmount || 0,
        discountAmount: b.discountAmount || 0,
        walletDeducted: b.walletDeducted || 0,
        partnerCommissionPercent: PARTNER_COMMISSION_PERCENT,
        commissionFee,
        netPartnerPayout,
        cancellationPolicy: svc?.cancellationPolicy || 'FLEXIBLE',
        status: b.status,
        paymentStatus: b.paymentStatus,
        notes: b.notes || null,
        customerName: b.user?.name || 'Customer',
        customerEmail: 'Protected (Admin View Only)',
        customerPhone: 'Protected (Admin View Only)',
        listing: { name: serviceName },
        serviceName,
        venue: b.venue || (svc ? { name: svc.name, city: svc.city } : null),
        user: { name: b.user?.name || 'Customer' },
        payments: b.payments,
      };
    });

    const formattedSection = (sectionBookings || []).map((sb: any) => {
      const grossEventValue = Number(sb.baseAmount || sb.fullAmount || sb.totalAmount || 0);
      const commissionFee = roundCurrency((grossEventValue * PARTNER_COMMISSION_PERCENT) / 100);
      const netPartnerPayout = roundCurrency(Math.max(0, grossEventValue - commissionFee));

      return {
        id: sb.id,
        ticketId: sb.ticketCode || sb.id,
        ticketCode: sb.ticketCode || sb.id,
        bookingDate: sb.bookingDate,
        date: sb.bookingDate,
        bookingTime: sb.bookingTime || null,
        bookingDays: sb.bookingDays || 1,
        bookingOption: sb.bookingOption || (sb.platesCount > 0 ? 'PER_PLATE' : 'DEFAULT'),
        hallIncluded: Boolean(sb.hallIncluded),
        guestCount: sb.guestCount || 0,
        platesCount: sb.platesCount || 0,
        vegPlatesCount: sb.vegPlatesCount || 0,
        nonVegPlatesCount: sb.nonVegPlatesCount || 0,
        menuType: sb.menuType || 'VEG',
        celebrationType: sb.celebrationType || null,
        selectedAddOns: sb.selectedAddOns || [],
        checkInStatus: sb.checkInStatus || 'PENDING',
        checkedInAt: sb.checkedInAt || null,
        createdAt: sb.createdAt,
        baseAmount: sb.baseAmount || grossEventValue,
        fullAmount: sb.fullAmount || grossEventValue,
        totalAmount: sb.totalAmount,
        paymentMode: sb.paymentMode || 'FULL',
        balanceDue: sb.balanceDue || 0,
        platformFee: sb.platformFee || 0,
        taxAmount: sb.taxAmount || 0,
        discountAmount: sb.discountAmount || 0,
        walletDeducted: sb.walletDeducted || 0,
        partnerCommissionPercent: PARTNER_COMMISSION_PERCENT,
        commissionFee,
        netPartnerPayout,
        cancellationPolicy: 'FLEXIBLE',
        status: sb.status || 'CONFIRMED',
        paymentStatus: sb.paymentStatus || 'PAID',
        notes: sb.notes || null,
        customerName: sb.userName || 'Customer',
        customerEmail: 'Protected (Admin View Only)',
        customerPhone: 'Protected (Admin View Only)',
        listing: { name: sb.item?.title || 'Celebration Booking' },
        serviceName: sb.item?.title || 'Celebration Booking',
        venue: { name: sb.item?.title, city: sb.item?.location },
        user: { name: sb.userName || 'Customer' },
        payments: [{ status: sb.paymentStatus || 'PAID', amount: sb.totalAmount }],
      };
    });

    const combined = [...formattedVenue, ...formattedSection].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    return res.json({
      success: true,
      data: combined,
      bookings: combined,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: total + formattedSection.length,
        totalPages: Math.ceil((total + formattedSection.length) / parseInt(limit)),
      },
    });
  } catch (error) {
    console.error('Get partner bookings error:', error);
    return sendSafeError(res, error, 'Failed to fetch bookings.');
  }
};

/**
 * GET /api/v1/partners/bookings/:id
 */
export const getPartnerBookingDetail = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const partnerId = req.user!.id;
    const booking = await prisma.booking.findFirst({
      where: {
        id,
        OR: [
          { partnerId },
          { venue: { partnerId } },
        ],
      },
      include: {
        user: { select: { name: true } },
        venue: { select: { name: true, city: true } },
        payments: true,
      },
    });

    if (!booking) {
      const sectionBooking = await prisma.customSectionBooking.findFirst({
        where: {
          id,
          OR: [{ partnerId }, { item: { partnerId } }],
        },
        include: { item: true },
      });
      if (sectionBooking) {
        const sanitizedSb = { ...sectionBooking } as any;
        delete sanitizedSb.checkInOtp;
        delete sanitizedSb.completionOtp;
        const grossValue = Number(sanitizedSb.baseAmount || sanitizedSb.fullAmount || sanitizedSb.totalAmount || 0);
        const commissionFee = roundCurrency((grossValue * PARTNER_COMMISSION_PERCENT) / 100);
        return res.json({
          success: true,
          data: {
            ...sanitizedSb,
            date: sanitizedSb.bookingDate,
            ticketId: sanitizedSb.ticketCode || sanitizedSb.id,
            serviceName: sanitizedSb.item?.title || 'Celebration Booking',
            listing: { name: sanitizedSb.item?.title || 'Celebration Booking' },
            venue: { name: sanitizedSb.item?.title, city: sanitizedSb.item?.location },
            user: { name: sanitizedSb.userName || 'Customer' },
            customerName: sanitizedSb.userName || 'Customer',
            customerPhone: 'Protected (Admin View Only)',
            customerEmail: 'Protected (Admin View Only)',
            partnerCommissionPercent: PARTNER_COMMISSION_PERCENT,
            commissionFee,
            netPartnerPayout: roundCurrency(Math.max(0, grossValue - commissionFee)),
          },
        });
      }
      return res.status(404).json({ success: false, error: 'Booking not found.' });
    }

    const svc = booking.serviceId
      ? await prisma.partnerService.findUnique({
          where: { id: booking.serviceId },
          select: { name: true, city: true, cancellationPolicy: true },
        })
      : null;

    const sanitizedBkg = { ...booking } as any;
    delete sanitizedBkg.checkInOtp;
    delete sanitizedBkg.completionOtp;
    const serviceName = booking.venue?.name || svc?.name || 'Celebration Service';
    const grossValue = Number(sanitizedBkg.baseAmount || sanitizedBkg.fullAmount || sanitizedBkg.totalAmount || 0);
    const commissionFee = roundCurrency((grossValue * PARTNER_COMMISSION_PERCENT) / 100);

    return res.json({
      success: true,
      data: {
        ...sanitizedBkg,
        serviceName,
        listing: { name: serviceName },
        user: { name: booking.user?.name || 'Customer' },
        customerName: booking.user?.name || 'Customer',
        customerPhone: 'Protected (Admin View Only)',
        customerEmail: 'Protected (Admin View Only)',
        cancellationPolicy: svc?.cancellationPolicy || 'FLEXIBLE',
        partnerCommissionPercent: PARTNER_COMMISSION_PERCENT,
        commissionFee,
        netPartnerPayout: roundCurrency(Math.max(0, grossValue - commissionFee)),
      },
    });
  } catch (error) {
    console.error('Get booking detail error:', error);
    return sendSafeError(res, error, 'Failed to fetch booking.');
  }
};

/**
 * PUT /api/v1/partners/bookings/:id/status
 */
export const updateBookingStatus = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const status = String(req.body?.status || '').trim().toUpperCase();
    const { otp, qrCode, reason } = req.body;
    const validStatuses = ['CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'CANCELLED'];

    if (!status || !validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: `Status must be one of: ${validStatuses.join(', ')}`,
      });
    }

    const enteredOtp = otp ? String(otp).trim() : null;
    const enteredQr = qrCode ? String(qrCode).trim() : null;
    const callerPartnerId = req.user!.id;

    const booking = await prisma.booking.findFirst({
      where: {
        id,
        OR: [{ partnerId: callerPartnerId }, { venue: { partnerId: callerPartnerId } }],
      },
      include: {
        venue: { select: { name: true } },
        partner: { select: { businessName: true, name: true } },
        user: { select: { id: true, name: true } },
      },
    });

    if (!booking) {
      const sectionBooking = await prisma.customSectionBooking.findFirst({
        where: {
          id,
          OR: [{ partnerId: callerPartnerId }, { item: { partnerId: callerPartnerId } }],
        },
        include: { item: true },
      });
      if (!sectionBooking) {
        return res.status(404).json({ success: false, error: 'Booking not found.' });
      }

      if (status === 'CHECKED_IN' && sectionBooking.checkInOtp) {
        const qrOk = enteredQr && enteredQr === sectionBooking.ticketCode;
        if (!enteredOtp && !qrOk) {
          return res.status(400).json({ success: false, error: '4-digit Check-In OTP or valid Pass QR is required.' });
        }
        if (enteredOtp && enteredOtp !== sectionBooking.checkInOtp && !qrOk) {
          return res.status(400).json({ success: false, error: 'Invalid 4-digit check-in OTP.' });
        }
      }

      if (status === 'COMPLETED') {
        const expectedCompOtp = sectionBooking.completionOtp || sectionBooking.checkInOtp;
        if (expectedCompOtp) {
          const qrOk = enteredQr && enteredQr === sectionBooking.ticketCode;
          if (!enteredOtp && !qrOk) {
            return res.status(400).json({ success: false, error: 'Please ask customer for their 4-digit Completion OTP.' });
          }
          if (enteredOtp && enteredOtp !== expectedCompOtp && !qrOk) {
            return res.status(400).json({ success: false, error: 'Invalid 4-digit completion OTP.' });
          }
        }
        const grossValue = Number(sectionBooking.baseAmount || sectionBooking.fullAmount || sectionBooking.totalAmount || 0);
        const commissionFee = roundCurrency((grossValue * PARTNER_COMMISSION_PERCENT) / 100);
        const netPayout = Math.max(1, roundCurrency(grossValue - commissionFee));
        const targetPId = sectionBooking.partnerId || sectionBooking.item?.partnerId || callerPartnerId;

        const completedSb = await prisma.$transaction(async (tx) => {
          const up = await tx.customSectionBooking.update({
            where: { id: sectionBooking.id },
            data: { status: 'COMPLETED', checkInStatus: 'COMPLETED', isCompleted: true, completedAt: new Date() },
          });
          if (!sectionBooking.isCompleted && targetPId) {
            const pUp = await tx.partner.update({
              where: { id: targetPId },
              data: { walletBalance: { increment: netPayout } },
              select: { walletBalance: true },
            });
            await tx.payout.create({
              data: { partnerId: targetPId, sectionBookingId: sectionBooking.id, grossAmount: grossValue, commissionFee, amount: netPayout, status: 'PENDING', referenceId: sectionBooking.id },
            });
            await tx.walletTransaction.create({
              data: { partnerId: targetPId, type: 'CREDIT', amount: netPayout, balanceAfter: pUp.walletBalance, reason: `Completed reservation #${sectionBooking.ticketCode}`, referenceId: sectionBooking.id },
            });
          }
          return up;
        });

        const safeOut = { ...completedSb } as any;
        delete safeOut.checkInOtp;
        delete safeOut.completionOtp;
        return res.json({ success: true, message: 'Reservation completed and payout unlocked!', data: safeOut, payoutAmount: netPayout });
      }

      if (status === 'CANCELLED') {
        const isPaid = sectionBooking.paymentStatus === 'PAID' || sectionBooking.paymentStatus === 'CAPTURED' || sectionBooking.status === 'CONFIRMED';
        const refundCalc = isPaid
          ? calculateCancellationRefund({
              paidAmount: Number(sectionBooking.totalAmount || 0),
              walletUsed: Number(sectionBooking.walletDeducted || 0),
              eventDate: sectionBooking.bookingDate,
              cancelledBy: 'PARTNER',
            })
          : { refundPercent: 0, refundAmount: 0 };

        const cancelledSb = await prisma.$transaction(async (tx) => {
          const up = await tx.customSectionBooking.update({
            where: { id: sectionBooking.id },
            data: {
              status: 'CANCELLED',
              paymentStatus: refundCalc.refundAmount > 0 ? 'REFUNDED' : sectionBooking.paymentStatus,
              refundedAmount: refundCalc.refundAmount,
              cancellationReason: reason ? String(reason).trim() : 'Cancelled by Partner',
              cancelledAt: new Date(),
              lockedUntil: null,
            },
          });
          if (isPaid && sectionBooking.itemId) {
            const it = await tx.customSectionItem.findUnique({ where: { id: sectionBooking.itemId }, select: { bookedSlots: true } });
            if (it && it.bookedSlots > 0) {
              await tx.customSectionItem.update({
                where: { id: sectionBooking.itemId },
                data: { bookedSlots: Math.max(0, it.bookedSlots - Math.max(1, sectionBooking.quantity || 1)) },
              });
            }
          }
          if (refundCalc.refundAmount > 0 && sectionBooking.userId) {
            const u = await tx.user.update({
              where: { id: sectionBooking.userId },
              data: { walletBalance: { increment: refundCalc.refundAmount } },
              select: { walletBalance: true },
            });
            await tx.walletTransaction.create({
              data: {
                userId: sectionBooking.userId,
                type: 'CREDIT',
                amount: refundCalc.refundAmount,
                balanceAfter: u.walletBalance,
                reason: `Partner cancellation 100% refund for #${sectionBooking.ticketCode}`,
                referenceId: sectionBooking.id,
              },
            });
          }
          return up;
        });

        const safeCancelled = { ...cancelledSb } as any;
        delete safeCancelled.checkInOtp;
        delete safeCancelled.completionOtp;
        return res.json({ success: true, message: 'Reservation cancelled & customer refunded.', data: safeCancelled });
      }

      const updatedSection = await prisma.customSectionBooking.update({
        where: { id },
        data: {
          status,
          checkInStatus: status === 'CHECKED_IN' ? 'CHECKED_IN' : sectionBooking.checkInStatus,
          checkedInAt: status === 'CHECKED_IN' ? new Date() : sectionBooking.checkedInAt,
        },
      });
      const safeOut = { ...updatedSection } as any;
      delete safeOut.checkInOtp;
      delete safeOut.completionOtp;
      return res.json({ success: true, message: `Reservation ${status.toLowerCase()} successfully.`, data: safeOut });
    }

    // Standard Venue / PartnerService Booking
    if (status === 'CHECKED_IN' && booking.checkInOtp) {
      const qrOk = enteredQr && (enteredQr === booking.ticketId || enteredQr === booking.id);
      if (!enteredOtp && !qrOk) {
        return res.status(400).json({ success: false, error: 'Please ask customer for the 4-digit Check-In OTP.' });
      }
      if (enteredOtp && enteredOtp !== booking.checkInOtp && !qrOk) {
        return res.status(400).json({ success: false, error: 'Invalid 4-digit check-in OTP.' });
      }
    }

    if (status === 'COMPLETED') {
      if (booking.completionOtp) {
        if (!enteredOtp) {
          return res.status(400).json({ success: false, error: 'Customer 4-digit Completion OTP is required to complete booking and unlock payout.' });
        }
        if (enteredOtp !== booking.completionOtp) {
          return res.status(400).json({ success: false, error: 'Invalid 4-digit completion OTP.' });
        }
      }
      if (booking.isCompleted || booking.status === 'COMPLETED') {
        return res.status(400).json({ success: false, error: 'Booking is already completed.' });
      }
      const grossValue = Number(booking.baseAmount || booking.fullAmount || booking.totalAmount || 0);
      const commissionFee = roundCurrency((grossValue * PARTNER_COMMISSION_PERCENT) / 100);
      const netPayout = Math.max(1, roundCurrency(grossValue - commissionFee));

      const completedBkg = await prisma.$transaction(async (tx) => {
        const up = await tx.booking.update({
          where: { id: booking.id },
          data: { status: 'COMPLETED', checkInStatus: 'COMPLETED', isCompleted: true, completedAt: new Date() },
        });
        const pUp = await tx.partner.update({
          where: { id: booking.partnerId },
          data: { walletBalance: { increment: netPayout } },
          select: { walletBalance: true },
        });
        await tx.payout.create({
          data: { partnerId: booking.partnerId, bookingId: booking.id, grossAmount: grossValue, commissionFee, amount: netPayout, status: 'PENDING', referenceId: booking.id },
        });
        await tx.walletTransaction.create({
          data: { partnerId: booking.partnerId, type: 'CREDIT', amount: netPayout, balanceAfter: pUp.walletBalance, reason: `Completed booking #${booking.ticketId || booking.id} payout`, referenceId: booking.id },
        });
        await tx.financialLedger.create({
          data: { type: 'CREDIT', entityId: booking.id, entityType: 'BOOKING', amount: netPayout, description: `Completion payout unlocked for ${booking.ticketId || booking.id}` },
        });
        return up;
      });
      const safeOut = { ...completedBkg } as any;
      delete safeOut.checkInOtp;
      delete safeOut.completionOtp;
      return res.json({ success: true, message: 'Celebration completed and payout unlocked!', data: safeOut, payoutAmount: netPayout });
    }

    if (status === 'CANCELLED') {
      const isPaid = booking.paymentStatus === 'CAPTURED' || booking.paymentStatus === 'PAID' || booking.status === 'CONFIRMED';
      const refundCalc = isPaid
        ? calculateCancellationRefund({
            paidAmount: Number(booking.totalAmount || 0),
            walletUsed: Number(booking.walletDeducted || 0),
            eventDate: booking.date,
            cancelledBy: 'PARTNER',
          })
        : { refundPercent: 0, refundAmount: 0 };

      const cancelledBkg = await prisma.$transaction(async (tx) => {
        const up = await tx.booking.update({
          where: { id: booking.id },
          data: {
            status: 'CANCELLED',
            paymentStatus: refundCalc.refundAmount > 0 ? 'REFUNDED' : booking.paymentStatus,
            refundedAmount: refundCalc.refundAmount,
            cancellationReason: reason ? String(reason).trim() : 'Cancelled by Partner',
            cancelledBy: 'PARTNER',
            cancelledAt: new Date(),
            lockedUntil: null,
          },
        });
        if (refundCalc.refundAmount > 0 && booking.userId) {
          const u = await tx.user.update({
            where: { id: booking.userId },
            data: { walletBalance: { increment: refundCalc.refundAmount } },
            select: { walletBalance: true },
          });
          await tx.walletTransaction.create({
            data: {
              userId: booking.userId,
              type: 'CREDIT',
              amount: refundCalc.refundAmount,
              balanceAfter: u.walletBalance,
              reason: `Partner cancellation 100% refund for #${booking.ticketId || booking.id}`,
              referenceId: booking.id,
            },
          });
        }
        return up;
      });

      const safeCancelled = { ...cancelledBkg } as any;
      delete safeCancelled.checkInOtp;
      delete safeCancelled.completionOtp;
      return res.json({ success: true, message: 'Booking cancelled and customer refunded.', data: safeCancelled });
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: {
        status,
        checkInStatus: status === 'CHECKED_IN' ? 'CHECKED_IN' : booking.checkInStatus,
        checkedInAt: status === 'CHECKED_IN' ? new Date() : booking.checkedInAt,
      },
    });

    await prisma.bookingEvent.create({
      data: {
        bookingId: updated.id,
        eventType: status === 'CONFIRMED' ? 'CONFIRMED' : 'CHECKED_IN',
        description: `Partner updated status to ${status}`,
      },
    }).catch(() => {});

    if (booking.userId) {
      const notifTitle = status === 'CONFIRMED' ? '🎉 Booking Confirmed by Partner!' : '✅ Guest Arrival Checked In';
      const notifMsg =
        status === 'CONFIRMED'
          ? `Your booking for "${booking.venue?.name || 'Celebration'}" has been confirmed by ${booking.partner?.businessName || 'the partner'}. Ticket ID: ${booking.ticketId || booking.id}.`
          : `Your arrival has been verified at "${booking.venue?.name || 'the venue'}".`;

      prisma.notification.create({ data: { title: notifTitle, message: notifMsg, targetRole: 'USER', type: 'BOOKING' } })
        .then(async (notif) => {
          await prisma.userNotification.create({ data: { userId: booking.userId, notificationId: notif.id, isRead: false } }).catch(() => {});
        })
        .catch(() => {});
    }

    const sanitized = { ...updated } as any;
    delete sanitized.checkInOtp;
    delete sanitized.completionOtp;

    return res.json({
      success: true,
      message: `Booking ${status.toLowerCase()} successfully.`,
      data: sanitized,
    });
  } catch (error) {
    console.error('Update booking status error:', error);
    return sendSafeError(res, error, 'Failed to update booking status.');
  }
};

// ==========================================
// PARTNER PAYOUTS & WALLET LEDGER
// ==========================================

/**
 * GET /api/v1/partners/payouts
 */
export const getPartnerPayouts = async (req: Request, res: Response) => {
  try {
    const partnerId = req.user!.id;
    const [partner, payouts, transactions] = await Promise.all([
      prisma.partner.findUnique({
        where: { id: partnerId },
        select: { id: true, walletBalance: true, bankAccount: true, bankIfsc: true, businessName: true },
      }),
      prisma.payout.findMany({
        where: { partnerId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.walletTransaction.findMany({
        where: { partnerId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }).catch(() => []),
    ]);

    if (!partner) {
      return res.status(404).json({ success: false, error: 'Partner not found.' });
    }

    const pendingPayoutTotal = payouts
      .filter((p) => p.status === 'PENDING' || p.status === 'PROCESSING')
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const settledPayoutTotal = payouts
      .filter((p) => p.status === 'PROCESSED')
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const totalCommissionPaid = payouts.reduce((sum, p) => sum + Number(p.commissionFee || 0), 0);

    return res.json({
      success: true,
      data: {
        walletBalance: partner.walletBalance || 0,
        pendingPayoutTotal: roundCurrency(pendingPayoutTotal),
        settledPayoutTotal: roundCurrency(settledPayoutTotal),
        totalCommissionPaid: roundCurrency(totalCommissionPaid),
        commissionPercent: PARTNER_COMMISSION_PERCENT,
        bankAccount: partner.bankAccount ? `****${partner.bankAccount.slice(-4)}` : null,
        bankIfsc: partner.bankIfsc || null,
        payouts,
        transactions,
      },
    });
  } catch (error) {
    return sendSafeError(res, error, 'Failed to load partner payout history.');
  }
};

// ==========================================
// PARTNER DASHBOARD
// ==========================================

/**
 * GET /api/v1/partners/dashboard
 */
export const getPartnerDashboard = async (req: Request, res: Response) => {
  try {
    const partnerId = req.user!.id;

    const partner = await prisma.partner.findUnique({
      where: { id: partnerId },
      select: {
        name: true,
        businessName: true,
        status: true,
        isVerified: true,
        walletBalance: true,
        hlpId: true,
        referralCode: true,
        createdAt: true,
      },
    });

    if (!partner) {
      return res.status(404).json({ success: false, error: 'Partner not found.' });
    }

    const [
      totalBookings,
      pendingBookings,
      completedBookings,
      cancelledBookings,
      totalServicesCount,
      activeServicesCount,
      totalVenuesCount,
      activeVenuesCount,
    ] = await Promise.all([
      prisma.booking.count({ where: { partnerId } }),
      prisma.booking.count({ where: { partnerId, status: 'PENDING' } }),
      prisma.booking.count({ where: { partnerId, status: 'COMPLETED' } }),
      prisma.booking.count({ where: { partnerId, status: 'CANCELLED' } }),
      prisma.partnerService.count({ where: { partnerId } }),
      prisma.partnerService.count({ where: { partnerId, status: 'APPROVED', isActive: true } }),
      prisma.venue.count({ where: { partnerId } }),
      prisma.venue.count({ where: { partnerId, status: { in: ['Active', 'Approved'] } } }),
    ]);

    const firstDayOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const activeStatuses = ['CONFIRMED', 'CHECKED_IN', 'COMPLETED'];

    const [revenueData, monthlyRevenue, pendingBalAgg, recentBookingsRaw] = await Promise.all([
      prisma.booking.aggregate({
        where: { partnerId, status: { in: activeStatuses } },
        _sum: { totalAmount: true, baseAmount: true, balanceDue: true },
      }),
      prisma.booking.aggregate({
        where: { partnerId, status: { in: activeStatuses }, createdAt: { gte: firstDayOfMonth } },
        _sum: { totalAmount: true, baseAmount: true },
      }),
      prisma.booking.aggregate({
        where: { partnerId, status: { in: ['CONFIRMED', 'CHECKED_IN'] }, balanceDue: { gt: 0 } },
        _sum: { balanceDue: true },
      }),
      prisma.booking.findMany({
        where: { partnerId },
        include: { user: { select: { name: true } }, venue: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
    ]);

    let sectionTotal = 0;
    let sectionPending = 0;
    let sectionCompleted = 0;
    let sectionCancelled = 0;
    let sectionRevenue = 0;
    let sectionMonthlyRevenue = 0;
    let recentSectionBookings: any[] = [];

    try {
      const secWhere = { OR: [{ partnerId }, { item: { partnerId } }] };
      const [sTotal, sPending, sCompleted, sCancelled, sRev, sMonthRev, sRecent] = await Promise.all([
        prisma.customSectionBooking.count({ where: secWhere }),
        prisma.customSectionBooking.count({ where: { ...secWhere, status: 'PENDING' } }),
        prisma.customSectionBooking.count({ where: { ...secWhere, status: 'COMPLETED' } }),
        prisma.customSectionBooking.count({ where: { ...secWhere, status: 'CANCELLED' } }),
        prisma.customSectionBooking.aggregate({
          where: { ...secWhere, status: { in: activeStatuses } },
          _sum: { totalAmount: true },
        }),
        prisma.customSectionBooking.aggregate({
          where: { ...secWhere, status: { in: activeStatuses }, createdAt: { gte: firstDayOfMonth } },
          _sum: { totalAmount: true },
        }),
        prisma.customSectionBooking.findMany({
          where: secWhere,
          include: { item: { select: { title: true } } },
          orderBy: { createdAt: 'desc' },
          take: 5,
        }),
      ]);

      sectionTotal = sTotal;
      sectionPending = sPending;
      sectionCompleted = sCompleted;
      sectionCancelled = sCancelled;
      sectionRevenue = sRev._sum?.totalAmount || 0;
      sectionMonthlyRevenue = sMonthRev._sum?.totalAmount || 0;
      recentSectionBookings = sRecent.map((sb: any) => ({
        id: sb.id,
        ticketId: sb.ticketCode,
        user: { name: sb.userName, phone: 'Protected (Admin View Only)' },
        serviceName: sb.item?.title || 'Celebration Booking',
        bookingOption: sb.bookingOption || 'DEFAULT',
        paymentMode: sb.paymentMode || 'FULL',
        balanceDue: sb.balanceDue || 0,
        totalAmount: sb.totalAmount,
        status: sb.status,
        createdAt: sb.createdAt,
      }));
    } catch {}

    const sanitizedRecentBookings = recentBookingsRaw.map((b: any) => ({
      id: b.id,
      ticketId: b.ticketId || b.id,
      date: b.date,
      bookingDate: b.date,
      user: { name: b.user?.name || 'Customer', phone: 'Protected (Admin View Only)' },
      serviceName: b.venue?.name || 'Celebration Service',
      bookingOption: b.bookingOption || 'DEFAULT',
      paymentMode: b.paymentMode || 'FULL',
      balanceDue: b.balanceDue || 0,
      baseAmount: b.baseAmount,
      totalAmount: b.totalAmount,
      status: b.status,
      createdAt: b.createdAt,
    }));

    const combinedRecentBookings = [...sanitizedRecentBookings, ...recentSectionBookings]
      .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 6);

    return res.json({
      success: true,
      data: {
        partner: {
          name: partner.name,
          businessName: partner.businessName,
          status: partner.status,
          isVerified: partner.isVerified,
          walletBalance: partner.walletBalance,
          hlpId: partner.hlpId,
          referralCode: partner.referralCode,
          memberSince: partner.createdAt,
        },
        stats: {
          totalBookings: totalBookings + sectionTotal,
          pendingBookings: pendingBookings + sectionPending,
          completedBookings: completedBookings + sectionCompleted,
          cancelledBookings: cancelledBookings + sectionCancelled,
          totalServices: totalServicesCount + totalVenuesCount,
          activeServices: activeServicesCount + activeVenuesCount,
          totalRevenue: (revenueData._sum.totalAmount || 0) + sectionRevenue,
          totalEventValue: (revenueData._sum.baseAmount || revenueData._sum.totalAmount || 0) + sectionRevenue,
          pendingArrivalBalance: pendingBalAgg._sum.balanceDue || 0,
          monthlyRevenue: (monthlyRevenue._sum.totalAmount || 0) + sectionMonthlyRevenue,
        },
        recentBookings: combinedRecentBookings,
      },
    });
  } catch (error) {
    console.error('Dashboard error:', error);
    return sendSafeError(res, error, 'Failed to load dashboard.');
  }
};

/**
 * GET /api/v1/partners/notifications
 */
export const getPartnerNotifications = async (req: Request, res: Response) => {
  try {
    const partnerId = req.user!.id;
    let notifications = await prisma.partnerNotification.findMany({
      where: { partnerId },
      include: { notification: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    if (notifications.length === 0) {
      const defaultNotifs = [
        {
          title: '🎉 Welcome to Happylokam Partner!',
          message: 'Your partner dashboard is active. Complete KYC verification to start receiving high-value event bookings.',
          type: 'SYSTEM',
        },
        {
          title: '🎁 Partner Referral Program Live',
          message: 'Share your unique referral code with fellow event vendors to earn ₹500 directly in your wallet on their registration.',
          type: 'OFFER',
        },
        {
          title: '⚡ Instant Payouts Active',
          message: 'Bank transfer withdrawals are processed securely within 24 hours directly to your verified bank account.',
          type: 'PAYMENT',
        },
      ];

      for (const item of defaultNotifs) {
        const notif = await prisma.notification.create({
          data: {
            title: item.title,
            message: item.message,
            targetRole: 'PARTNER',
            type: item.type,
          },
        });
        await prisma.partnerNotification.create({
          data: { partnerId, notificationId: notif.id, isRead: false },
        });
      }

      notifications = await prisma.partnerNotification.findMany({
        where: { partnerId },
        include: { notification: true },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });
    }

    // Merge public broadcasts targeted to ALL or PARTNER
    const partnerNotifIds = new Set(notifications.map(pn => pn.notificationId));
    const publicNotifs = await prisma.notification.findMany({
      where: {
        targetRole: { in: ['ALL', 'PARTNER'] },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    const additionalPublic = publicNotifs
      .filter(pn => !partnerNotifIds.has(pn.id))
      .map(pn => ({
        id: `pub_${pn.id}`,
        partnerId,
        notificationId: pn.id,
        isRead: false,
        createdAt: pn.createdAt,
        notification: pn,
      }));

    const combined = [...notifications, ...additionalPublic].sort((a, b) => 
      new Date(b.createdAt || (b as any).notification?.createdAt || 0).getTime() -
      new Date(a.createdAt || (a as any).notification?.createdAt || 0).getTime()
    );

    return res.json({ success: true, data: combined });
  } catch (error: any) {
    console.error('Get notifications error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch notifications.' });
  }
};

/**
 * PUT /api/v1/partners/notifications/:id/read
 */
export const markNotificationRead = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const partnerId = req.user!.id;
    if (id.startsWith('pub_')) {
      const notifId = id.replace(/^pub_/, '');
      const existing = await prisma.partnerNotification.findFirst({ where: { partnerId, notificationId: notifId } });
      if (!existing) {
        await prisma.partnerNotification.create({ data: { partnerId, notificationId: notifId, isRead: true } }).catch(() => {});
      } else {
        await prisma.partnerNotification.updateMany({ where: { partnerId, notificationId: notifId }, data: { isRead: true } });
      }
      return res.json({ success: true, message: 'Notification marked as read.' });
    }
    await prisma.partnerNotification.updateMany({
      where: { id, partnerId },
      data: { isRead: true },
    });
    return res.json({ success: true, message: 'Notification marked as read.' });
  } catch (error) {
    return sendSafeError(res, error, 'Failed to mark notification.');
  }
};

// ==========================================
// ADMIN → PARTNER MANAGEMENT
// ==========================================

/**
 * GET /api/v1/admin/partners
 */
export const adminListPartners = async (req: Request, res: Response) => {
  try {
    const status = req.query.status ? String(req.query.status) : undefined;
    const search = req.query.search ? String(req.query.search) : undefined;
    const page = String(req.query.page || '1');
    const limit = String(req.query.limit || '20');
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const where: any = {};
    if (status && status !== 'ALL') where.status = status;
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { businessName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { hlpId: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [partners, total] = await Promise.all([
      prisma.partner.findMany({
        where,
        select: {
          id: true,
          hlpId: true,
          name: true,
          email: true,
          phone: true,
          businessName: true,
          categories: true,
          location: true,
          status: true,
          isVerified: true,
          subscriptionStatus: true,
          subscriptionEnd: true,
          referralCode: true,
          referredByCode: true,
          walletBalance: true,
          createdAt: true,
          subscriptions: {
            select: {
              id: true,
              amount: true,
              status: true,
              razorpayPaymentId: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
          _count: { select: { bookings: true, services: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: parseInt(limit),
      }),
      prisma.partner.count({ where }),
    ]);

    return res.json({
      success: true,
      data: partners,
      pagination: { page: parseInt(page), limit: parseInt(limit), total },
    });
  } catch (error: any) {
    console.error('Admin list partners error:', error);
    return res.status(500).json({ success: false, error: 'Failed to list partners.' });
  }
};

/**
 * PUT /api/v1/admin/partners/:id/approve
 */
export const adminApprovePartner = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const partner = await prisma.partner.update({
      where: { id },
      data: { status: 'VERIFIED', isVerified: true },
    });

    const notification = await prisma.notification.create({
      data: {
        title: '🎉 Account Approved!',
        message: 'Your partner account has been approved. You can now add services and start receiving bookings.',
        targetRole: 'PARTNER',
        type: 'IN_APP',
      },
    });
    await prisma.partnerNotification.create({
      data: { partnerId: partner.id, notificationId: notification.id },
    });

    return res.json({
      success: true,
      message: `Partner ${partner.businessName} approved.`,
      data: { id: partner.id, status: 'VERIFIED' },
    });
  } catch (error: any) {
    console.error('Admin approve partner error:', error);
    return res.status(500).json({ success: false, error: 'Failed to approve partner.' });
  }
};

/**
 * PUT /api/v1/admin/partners/:id/reject
 */
export const adminRejectPartner = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const { reason } = req.body;
    const partner = await prisma.partner.update({
      where: { id },
      data: { status: 'REJECTED' },
    });

    const notification = await prisma.notification.create({
      data: {
        title: 'Application Update',
        message: reason || 'Your partner application was not approved at this time. Please contact HappyLokam Support.',
        targetRole: 'PARTNER',
        type: 'IN_APP',
      },
    });
    await prisma.partnerNotification.create({
      data: { partnerId: partner.id, notificationId: notification.id },
    });

    return res.json({ success: true, message: `Partner ${partner.businessName} rejected.` });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: 'Failed to reject partner.' });
  }
};

/**
 * PUT /api/v1/admin/partners/:id/suspend
 */
export const adminSuspendPartner = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const partner = await prisma.partner.update({
      where: { id },
      data: { status: 'SUSPENDED' },
    });
    return res.json({ success: true, message: `Partner ${partner.businessName} suspended.` });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: 'Failed to suspend partner.' });
  }
};

/**
 * GET /api/v1/partners/admin/services
 * Unified endpoint for Admin approvals: fetches all pending & reviewed Services AND Venues
 */
export const getAllPartnerServicesAdmin = async (req: Request, res: Response) => {
  try {
    const { status, category, search } = req.query;
    const serviceWhere: any = {};
    const venueWhere: any = {};

    if (status && status !== 'ALL') {
      serviceWhere.status = String(status);
      if (status === 'APPROVED') {
        venueWhere.status = 'Active';
      } else if (status === 'PENDING_REVIEW') {
        venueWhere.status = 'PendingApproval';
      } else if (status === 'REJECTED') {
        venueWhere.status = 'Rejected';
      } else {
        venueWhere.status = String(status);
      }
    }

    if (category && category !== 'ALL') {
      serviceWhere.category = String(category);
    }

    if (search) {
      serviceWhere.OR = [
        { name: { contains: String(search), mode: 'insensitive' } },
        { location: { contains: String(search), mode: 'insensitive' } },
        { city: { contains: String(search), mode: 'insensitive' } },
      ];
      venueWhere.OR = [
        { name: { contains: String(search), mode: 'insensitive' } },
        { description: { contains: String(search), mode: 'insensitive' } },
        { city: { contains: String(search), mode: 'insensitive' } },
      ];
    }

    const partnerSelect = {
      id: true,
      name: true,
      businessName: true,
      email: true,
      phone: true,
      location: true,
      isVerified: true
    };

    const [services, venues] = await Promise.all([
      (!category || category !== 'VENUE') ? prisma.partnerService.findMany({
        where: serviceWhere,
        include: { partner: { select: partnerSelect } },
        orderBy: { createdAt: 'desc' }
      }) : Promise.resolve([]),
      (!category || category === 'VENUE' || category === 'ALL') ? prisma.venue.findMany({
        where: venueWhere,
        include: { partner: { select: partnerSelect } },
        orderBy: { createdAt: 'desc' }
      }) : Promise.resolve([])
    ]);

    const normalizedVenues = venues.map((v: any) => ({
      id: v.id,
      partnerId: v.partnerId,
      name: v.name,
      description: v.description || '',
      category: 'VENUE',
      pricing: v.price || 0,
      pricingUnit: 'PER_EVENT',
      capacity: v.maxGuests || 1000,
      images: Array.isArray(v.images) ? v.images : [],
      location: v.city || 'Patna',
      city: v.city || 'Patna',
      status: v.status === 'Active' ? 'APPROVED' : (v.status === 'PendingApproval' ? 'PENDING_REVIEW' : (v.status === 'Rejected' ? 'REJECTED' : v.status)),
      createdAt: v.createdAt,
      partner: v.partner,
      type: 'VENUE'
    }));

    const combined = [...services, ...normalizedVenues].sort(
      (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    return res.status(200).json({ success: true, count: combined.length, data: combined, services: combined });
  } catch (error: any) {
    console.error('Error fetching admin partner services:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch partner services.' });
  }
};

/**
 * PUT /api/v1/partners/admin/services/:id/review
 * Unified review handler for both Partner Services and Venues
 */
export const adminReviewService = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const { status, remarks } = req.body;
    if (!['APPROVED', 'REJECTED'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Status must be APPROVED or REJECTED.' });
    }

    // 1. Try finding and updating PartnerService
    const existingService = await prisma.partnerService.findUnique({ where: { id }, include: { partner: true } });
    if (existingService) {
      const service = await prisma.partnerService.update({
        where: { id },
        data: { 
          status, 
          isActive: status === 'APPROVED',
          adminRemarks: remarks || null 
        },
        include: { partner: true },
      });

      try {
        const notif = await prisma.notification.create({
          data: {
            title: status === 'APPROVED' ? 'Service Approved!' : 'Service Needs Revision',
            message: `Your service "${service.name}" has been ${status.toLowerCase()} by HappyLokam Support.${remarks ? ` Feedback: ${remarks}` : ''}`,
            targetRole: 'PARTNER',
            type: 'IN_APP',
          },
        });
        await prisma.partnerNotification.create({
          data: {
            partnerId: service.partnerId,
            notificationId: notif.id,
          },
        });
      } catch (notifErr) {
        console.error('Failed to notify partner of service review:', notifErr);
      }

      logAdminActivity(
        'SERVICE_REVIEW',
        `Service ${status}: ${service.name}`,
        `Admin reviewed service "${service.name}" for partner ${service.partner?.businessName || service.partnerId} -> ${status}`,
        { serviceId: service.id, partnerId: service.partnerId, status, remarks },
        status === 'APPROVED' ? 'SUCCESS' : 'WARNING'
      ).catch(() => {});

      return res.json({ success: true, message: `Service ${status.toLowerCase()}.`, data: service });
    }

    // 2. Try finding and updating Venue
    const existingVenue = await prisma.venue.findUnique({ where: { id }, include: { partner: true } });
    if (existingVenue) {
      const venueStatus = status === 'APPROVED' ? 'Active' : 'Rejected';
      const venue = await prisma.venue.update({
        where: { id },
        data: { status: venueStatus },
        include: { partner: true },
      });

      try {
        const notif = await prisma.notification.create({
          data: {
            title: status === 'APPROVED' ? 'Venue Approved!' : 'Venue Needs Revision',
            message: `Your venue "${venue.name}" has been ${status.toLowerCase()} by HappyLokam Support.${remarks ? ` Feedback: ${remarks}` : ''}`,
            targetRole: 'PARTNER',
            type: 'IN_APP',
          },
        });
        if (venue.partnerId) {
          await prisma.partnerNotification.create({
            data: {
              partnerId: venue.partnerId,
              notificationId: notif.id,
            },
          });
        }
      } catch (notifErr) {
        console.error('Failed to notify partner of venue review:', notifErr);
      }

      logAdminActivity(
        'VENUE_REVIEW',
        `Venue ${status}: ${venue.name}`,
        `Admin reviewed venue "${venue.name}" for partner ${venue.partner?.businessName || venue.partnerId} -> ${status}`,
        { venueId: venue.id, partnerId: venue.partnerId, status, remarks },
        status === 'APPROVED' ? 'SUCCESS' : 'WARNING'
      ).catch(() => {});

      return res.json({ success: true, message: `Venue ${status.toLowerCase()}.`, data: venue });
    }

    return res.status(404).json({ success: false, error: 'Listing not found.' });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: 'Failed to review listing.' });
  }
};

// ==========================================
// PARTNER ₹99 SERVER CHARGE / ONBOARDING PAYMENT
// ==========================================

/**
 * POST /api/v1/partners/pay-server-charge
 * Creates ₹99 Razorpay order for partner onboarding & cloud hosting
 */
export const payServerCharge = async (req: Request, res: Response) => {
  try {
    const partnerId = req.user!.id;
    const partner = await prisma.partner.findUnique({ where: { id: partnerId } });

    if (!partner) {
      return res.status(404).json({ success: false, error: 'Partner not found.' });
    }

    const plan = await prisma.subscriptionPlan.findFirst({
      where: {
        OR: [
          { name: 'Partner Monthly Subscription' },
          { billingInterval: 'MONTHLY' }
        ]
      }
    });
    
    // If Admin turned subscription requirement OFF, activate for free
    if (plan && !plan.active) {
      const oneMonth = new Date();
      oneMonth.setDate(oneMonth.getDate() + 30);
      const updated = await prisma.partner.update({
        where: { id: partnerId },
        data: { subscriptionStatus: 'ACTIVE', subscriptionEnd: oneMonth, status: 'VERIFIED', isVerified: true }
      });
      return res.status(200).json({
        success: true,
        isFreeOnboarding: true,
        message: 'Partner Subscription Fee is currently waived! Your account has been activated for free.',
        data: { partner: updated }
      });
    }

    const SERVER_CHARGE_INR = plan?.amount || 99; // Rs. 99 server onboarding fee
    const amountInPaise = Math.round(SERVER_CHARGE_INR * 100);
    const receipt = `srv_chg_${partner.hlpId}_${Date.now()}`;

    let order;
    try {
      order = await razorpayClient.orders.create({
        amount: amountInPaise,
        currency: 'INR',
        receipt,
        notes: {
          partnerId: partner.id,
          subscriptionForPartnerId: partner.id,
          hlpId: partner.hlpId,
          purpose: 'HappyLokam Partner ₹99 Cloud Server & Listing Activation',
        },
      });
    } catch (err: any) {
      console.warn('Razorpay server charge order creation fallback:', err.message);
      if (process.env.NODE_ENV === 'test' && process.env.ALLOW_MOCK_PAYMENT === 'true') {
        order = {
          id: `order_srv_mock_${Date.now()}`,
          amount: amountInPaise,
          currency: 'INR',
          receipt,
          status: 'created',
        };
      } else {
        return res.status(502).json({
          success: false,
          error: 'Could not initialize ₹99 payment order with Razorpay. Please try again.',
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: '₹99 Server Charge Order created successfully.',
      data: {
        orderId: order.id,
        amount: SERVER_CHARGE_INR,
        amountPaise: amountInPaise,
        currency: 'INR',
        partner: {
          name: partner.name,
          email: partner.email,
          phone: partner.phone,
          businessName: partner.businessName,
        },
      },
    });
  } catch (error: any) {
    console.error('Error creating server charge order:', error);
    return sendSafeError(res, error, 'Payment order creation failed.');
  }
};

/**
 * POST /api/v1/partners/verify-server-charge
 * Verifies ₹99 Razorpay signature + capture status, prevents replay, activates monthly subscription.
 */
export const verifyServerCharge = async (req: Request, res: Response) => {
  try {
    const partnerId = req.user!.id;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id) {
      return res.status(400).json({ success: false, error: 'Missing payment signature verification details' });
    }

    const isMockTest = process.env.NODE_ENV === 'test' && process.env.ALLOW_MOCK_PAYMENT === 'true';
    const isValid = verifyPaymentSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature || '');
    if (!isValid && !isMockTest) {
      return res.status(400).json({ success: false, error: 'Invalid payment signature. Transaction rejected.' });
    }

    const plan = await prisma.subscriptionPlan.findFirst({
      where: { OR: [{ name: 'Partner Monthly Subscription' }, { billingInterval: 'MONTHLY' }] },
    }).catch(() => null);
    const expectedAmount = plan?.amount || 99.0;

    let verifiedAmount = expectedAmount;
    if (!isMockTest) {
      try {
        const rzpPayment: any = await razorpayClient.payments.fetch(razorpay_payment_id);
        if (rzpPayment.order_id && rzpPayment.order_id !== razorpay_order_id) {
          return res.status(400).json({ success: false, error: 'Payment does not match order ID.' });
        }
        if (rzpPayment.status !== 'captured') {
          return res.status(400).json({ success: false, error: `Payment is ${rzpPayment.status}, not captured.` });
        }
        verifiedAmount = toRupees(rzpPayment.amount);
        if (Math.abs(verifiedAmount - expectedAmount) > 1) {
          return res.status(400).json({ success: false, error: `Payment amount ₹${verifiedAmount} does not match ₹${expectedAmount}.` });
        }
      } catch (fetchErr: any) {
        return res.status(400).json({ success: false, error: 'Unable to verify ₹99 payment with Razorpay gateway.' });
      }
    }

    const existingSub = await prisma.partnerSubscription.findFirst({
      where: { razorpayPaymentId: razorpay_payment_id, status: 'ACTIVE' },
    });
    if (existingSub) {
      return res.status(400).json({ success: false, error: 'This subscription payment has already been processed.' });
    }

    const partner = await prisma.partner.findUnique({ where: { id: partnerId }, select: { status: true } });
    if (!partner) {
      return res.status(404).json({ success: false, error: 'Partner account not found.' });
    }
    if (partner.status === 'REJECTED' || partner.status === 'SUSPENDED') {
      return res.status(403).json({ success: false, error: 'Rejected or suspended accounts cannot activate subscription.' });
    }

    const oneMonthFromNow = new Date();
    oneMonthFromNow.setDate(oneMonthFromNow.getDate() + 30);

    const subscription = await prisma.partnerSubscription.create({
      data: {
        partnerId,
        planId: plan?.id || null,
        amount: verifiedAmount,
        razorpayOrderId: razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        status: 'ACTIVE',
        startDate: new Date(),
        endDate: oneMonthFromNow,
      },
    });

    const updatedPartner = await prisma.partner.update({
      where: { id: partnerId },
      data: {
        subscriptionStatus: 'ACTIVE',
        subscriptionEnd: oneMonthFromNow,
      },
    });

    const notif = await prisma.notification.create({
      data: {
        title: '⚡ Server Charge & Monthly Listing Activated!',
        message: `Your ₹${verifiedAmount}/Month Cloud Server Activation is confirmed for ${updatedPartner.businessName}!`,
        targetRole: 'PARTNER',
        type: 'IN_APP',
      },
    });

    await prisma.partnerNotification.create({
      data: {
        partnerId,
        notificationId: notif.id,
      },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: '₹99 Monthly Server Charge verified and Subscription Activated!',
      data: {
        subscriptionId: subscription.id,
        subscriptionStatus: updatedPartner.subscriptionStatus,
        status: updatedPartner.status,
        isVerified: updatedPartner.isVerified,
        endDate: oneMonthFromNow,
      },
    });
  } catch (error: any) {
    console.error('Error verifying server charge:', error);
    return sendSafeError(res, error, 'Subscription payment verification failed.');
  }
};

/**
 * PUT /api/v1/admin/partners/:id/activate
 */
export const adminActivatePartner = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const oneMonth = new Date();
    oneMonth.setDate(oneMonth.getDate() + 30);
    const partner = await prisma.partner.update({
      where: { id },
      data: { status: 'VERIFIED', isVerified: true, subscriptionStatus: 'ACTIVE', subscriptionEnd: oneMonth },
    });
    return res.json({ success: true, message: `Partner ${partner.businessName} activated successfully.`, data: partner });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: 'Failed to activate partner.' });
  }
};

/**
 * GET /api/v1/partners/subscription-config
 * Public / Partner query to check if the ₹99 monthly subscription is mandatory or waived
 */
export const getPartnerSubscriptionConfig = async (req: Request, res: Response) => {
  try {
    const plan = await prisma.subscriptionPlan.findFirst({
      where: {
        OR: [
          { name: 'Partner Monthly Subscription' },
          { billingInterval: 'MONTHLY' }
        ]
      }
    });
    return res.status(200).json({
      success: true,
      subscriptionRequired: plan ? plan.active : true,
      amount: plan ? plan.amount : 99.0,
      currency: 'INR',
      billingInterval: 'MONTHLY',
      features: plan?.features || []
    });
  } catch (error: any) {
    return res.status(200).json({
      success: true,
      subscriptionRequired: true,
      amount: 99.0,
      currency: 'INR',
      billingInterval: 'MONTHLY',
      features: []
    });
  }
};


/**
 * POST /api/v1/partners/change-password
 * Change password for authenticated partner
 */
export const changePartnerPassword = async (req: Request, res: Response) => {
  try {
    const partnerId = (req as any).partner?.id || (req as any).user?.id;
    if (!partnerId) {
      return res.status(401).json({ success: false, error: 'Unauthorized. Partner authentication required.' });
    }

    const { currentPassword, newPassword } = req.body;
    if (!newPassword || String(newPassword).trim().length < 6) {
      return res.status(400).json({ success: false, error: 'New password must be at least 6 characters long.' });
    }

    const partner = await prisma.partner.findUnique({ where: { id: partnerId } });
    if (!partner) {
      return res.status(404).json({ success: false, error: 'Partner account not found.' });
    }

    // Check current password if not registered via OTP/Google placeholder
    if (partner.passwordHash && !partner.passwordHash.startsWith('otp_') && !partner.passwordHash.startsWith('google_')) {
      if (!currentPassword) {
        return res.status(400).json({ success: false, error: 'Please enter your current password.' });
      }
      let isMatch = false;
      try {
        isMatch = await bcrypt.compare(currentPassword, partner.passwordHash);
      } catch {
        isMatch = currentPassword === partner.passwordHash;
      }
      if (!isMatch) {
        return res.status(400).json({ success: false, error: 'Current password does not match.' });
      }
    }

    const newHash = await bcrypt.hash(String(newPassword).trim(), 12);
    await prisma.partner.update({
      where: { id: partnerId },
      data: { passwordHash: newHash },
    });

    return res.status(200).json({ success: true, message: 'Partner account password updated successfully.' });
  } catch (error: any) {
    console.error('changePartnerPassword error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Internal server error' });
  }
};

/**
 * POST /api/v1/partners/reset-data
 * Completely delete all bookings, services, and notifications for the authenticated partner
 */
export const resetPartnerData = async (req: Request, res: Response) => {
  try {
    const partnerId = (req as any).partner?.id || (req as any).user?.id;
    if (!partnerId) {
      return res.status(401).json({ success: false, error: 'Unauthorized. Partner authentication required.' });
    }

    // 1. Delete all booking events for this partner's bookings
    const partnerBookings = await prisma.booking.findMany({
      where: { partnerId },
      select: { id: true },
    });
    const bookingIds = partnerBookings.map((b) => b.id);

    if (bookingIds.length > 0) {
      await prisma.bookingEvent.deleteMany({
        where: { bookingId: { in: bookingIds } },
      }).catch(() => {});
      // 2. Delete all bookings for this partner
      await prisma.booking.deleteMany({
        where: { id: { in: bookingIds } },
      }).catch(() => {});
    }

    // 3. Delete all partner notifications
    await prisma.partnerNotification.deleteMany({
      where: { partnerId },
    }).catch(() => {});

    // 4. Delete all partner services
    await prisma.partnerService.deleteMany({
      where: { partnerId },
    }).catch(() => {});

    // 5. Reset partner wallet balance to 0
    await prisma.partner.update({
      where: { id: partnerId },
      data: { walletBalance: 0 },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'All partner bookings, services, and notifications have been completely wiped.',
    });
  } catch (error: any) {
    console.error('resetPartnerData error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Internal server error' });
  }
};

/**
 * POST /api/v1/partners/admin/purge-all-partner-data
 * Admin purge of all partner bookings, services, and notifications
 */
export const adminPurgeAllPartnerData = async (_req: Request, res: Response) => {
  try {
    await prisma.bookingEvent.deleteMany({}).catch(() => {});
    await prisma.booking.deleteMany({}).catch(() => {});
    await prisma.partnerNotification.deleteMany({}).catch(() => {});
    await prisma.partnerService.deleteMany({}).catch(() => {});
    await prisma.partner.updateMany({
      data: { walletBalance: 0 },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'All partner data, bookings, and services have been purged successfully.',
    });
  } catch (error: any) {
    console.error('adminPurgeAllPartnerData error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Internal server error' });
  }
};
