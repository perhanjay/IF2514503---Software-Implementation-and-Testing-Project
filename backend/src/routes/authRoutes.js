import { Router } from 'express';
import { AuthController } from '../controllers/authController.js';
import { authenticate } from '../middlewares/auth.js';
import { requireTurnstile } from '../middlewares/turnstile.js';
import {
  authForgotPasswordLimiter,
  authGuestSessionLimiter,
  authLoginLimiter,
  authRegisterLimiter,
  authResendVerificationLimiter,
  authResetPasswordLimiter
} from '../middlewares/rateLimit.js';
import { EmailDeliveryService } from '../services/emailDeliveryService.js';

const router = Router();

/** Expose the captured email outbox only in the configured test transport. */
function ensureTestOutboxEnabled(req, res, next) {
  const transport = (process.env.EMAIL_TRANSPORT || '').trim().toLowerCase();
  if (process.env.NODE_ENV === 'production' || transport !== 'capture') {
    return res.status(404).json({ error: 'Not found' });
  }
  return next();
}

router.get('/providers', AuthController.getAuthProviders);
router.get('/google', AuthController.googleInit);
router.get('/google/callback', AuthController.googleCallback);
router.post('/google/exchange', AuthController.googleExchange);
router.post('/register', authRegisterLimiter, requireTurnstile('register'), AuthController.register);
router.post('/verify-email', AuthController.verifyEmail);
router.post('/resend-verification', authResendVerificationLimiter, requireTurnstile('resend_verification'), AuthController.resendVerification);
router.post('/login', authLoginLimiter, requireTurnstile('login'), AuthController.login);
router.post('/guest-session', authGuestSessionLimiter, AuthController.guestSession);
router.post('/forgot-password', authForgotPasswordLimiter, requireTurnstile('forgot_password'), AuthController.forgotPassword);
router.post('/reset-password', authResetPasswordLimiter, AuthController.resetPassword);
router.get('/me', authenticate, AuthController.getMe);
router.put('/profile', authenticate, AuthController.updateProfile);
router.patch('/profile', authenticate, AuthController.updateProfile);
router.put('/change-password', authenticate, AuthController.changePassword);
router.post('/change-password', authenticate, AuthController.changePassword);

/** Return captured test emails filtered by recipient or message type. */
router.get('/test-outbox', ensureTestOutboxEnabled, (req, res) => {
  const to = typeof req.query.to === 'string' ? req.query.to : undefined;
  const type = typeof req.query.type === 'string' ? req.query.type : undefined;
  const emails = EmailDeliveryService.getCapturedEmails({ to, type });
  return res.json({
    emails,
    latest: emails.at(-1) ?? null
  });
});

/** Clear the captured email outbox between test scenarios. */
router.delete('/test-outbox', ensureTestOutboxEnabled, (_req, res) => {
  EmailDeliveryService.clearCapturedEmails();
  return res.json({ cleared: true });
});

export default router;
