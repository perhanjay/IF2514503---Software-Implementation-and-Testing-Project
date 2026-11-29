import { Router } from 'express';
import { AuthController } from '../controllers/authController.js';
import { authenticate } from '../middlewares/auth.js';
import { requireTurnstile } from '../middlewares/turnstile.js';
import { EmailDeliveryService } from '../services/emailDeliveryService.js';

const router = Router();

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
router.post('/register', requireTurnstile('register'), AuthController.register);
router.post('/verify-email', AuthController.verifyEmail);
router.post('/resend-verification', requireTurnstile('resend_verification'), AuthController.resendVerification);
router.post('/login', requireTurnstile('login'), AuthController.login);
router.post('/guest-session', AuthController.guestSession);
router.post('/forgot-password', requireTurnstile('forgot_password'), AuthController.forgotPassword);
router.post('/reset-password', AuthController.resetPassword);
router.get('/me', authenticate, AuthController.getMe);
router.put('/profile', authenticate, AuthController.updateProfile);
router.patch('/profile', authenticate, AuthController.updateProfile);
router.put('/change-password', authenticate, AuthController.changePassword);
router.post('/change-password', authenticate, AuthController.changePassword);

router.get('/test-outbox', ensureTestOutboxEnabled, (req, res) => {
  const to = typeof req.query.to === 'string' ? req.query.to : undefined;
  const type = typeof req.query.type === 'string' ? req.query.type : undefined;
  const emails = EmailDeliveryService.getCapturedEmails({ to, type });
  return res.json({
    emails,
    latest: emails.at(-1) ?? null
  });
});

router.delete('/test-outbox', ensureTestOutboxEnabled, (_req, res) => {
  EmailDeliveryService.clearCapturedEmails();
  return res.json({ cleared: true });
});

export default router;
