import { Router } from 'express';
import {
  registerUser,
  login,
  getMe,
  getSession,
  logout,
  firebaseLogin,
  refreshToken,
  resetPassword,
  sendAuthOtp,
  verifyAuthOtp,
  loginWithOtp,
} from '../controllers/auth.controller';
import { registerPartner } from '../controllers/partner.controller';
import { requireAuth, optionalAuth } from '../middleware/auth.middleware';

const router = Router();

router.post('/register', registerUser);
router.post('/partner/register', registerPartner);
router.post('/login', login);
router.post('/login-otp', loginWithOtp);
router.post('/firebase-login', firebaseLogin);
router.post('/send-otp', sendAuthOtp);
router.post('/verify-otp', verifyAuthOtp);
router.post('/reset-password', resetPassword);
router.post('/refresh', refreshToken);
router.get('/session', optionalAuth, getSession);
router.get('/me', requireAuth, getMe);
router.post('/logout', logout);

export default router;
