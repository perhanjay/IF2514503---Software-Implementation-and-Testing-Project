import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import prisma from './config/prisma.js';
import redis from './config/redis.js';
import { ensureBucketExists } from './config/s3.js';
import { createCorsOptions } from './config/cors.js';
import { globalApiLimiter, statusPollingLimiter } from './middlewares/rateLimit.js';
import authRoutes from './routes/authRoutes.js';
import walletRoutes from './routes/walletRoutes.js';
import paymentRoutes from './routes/paymentRoutes.js';
import sessionRoutes from './routes/sessionRoutes.js';
import adminUserRoutes from './routes/adminUserRoutes.js';
import adminTransactionRoutes from './routes/adminTransactionRoutes.js';
import workbenchRoutes from './routes/workbenchRoutes.js';

dotenv.config();

const app = express();

app.set('trust proxy', 1);
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' }
  })
);
app.use(cors(createCorsOptions()));
app.use(express.json({ limit: '2mb' }));
app.get('/api/v1/workbench/jobs/:jobId', statusPollingLimiter);
app.get('/api/v1/sessions/:id/job-status', statusPollingLimiter);
app.get('/api/v1/payments/orders/:id/status', statusPollingLimiter);
app.use('/api/v1', globalApiLimiter);

// Routes API
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/wallet', walletRoutes);
app.use('/api/v1/payments', paymentRoutes);
app.use('/api/v1/sessions', sessionRoutes);
app.use('/api/v1/admin/users', adminUserRoutes);
app.use('/api/v1/admin/transactions', adminTransactionRoutes);
app.use('/api/v1/workbench', workbenchRoutes);

// Health Check API
app.get('/api/health', async (req, res) => {
  // Send the basic API readiness response.
  const isProd = process.env.NODE_ENV === 'production';
  const status = {
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    database: 'UNKNOWN',
    redis: 'UNKNOWN',
    storage: 'UNKNOWN'
  };

  try {
    await prisma.$queryRaw`SELECT 1`;
    status.database = 'CONNECTED';
  } catch (err) {
    console.error('[Health Check Database Error]', err.message);
    status.database = isProd ? 'DISCONNECTED' : `ERROR: ${err.message}`;
  }

  try {
    if (redis.status !== 'ready') {
      await redis.connect();
    }
    const pong = await redis.ping();
    status.redis = pong === 'PONG' ? 'CONNECTED' : 'DISCONNECTED';
  } catch (err) {
    console.error('[Health Check Redis Error]', err.message);
    status.redis = isProd ? 'DISCONNECTED' : `ERROR: ${err.message}`;
  }

  try {
    // Probe storage separately so the status identifies which dependency is unavailable.
    await ensureBucketExists();
    status.storage = 'CONNECTED';
  } catch (err) {
    console.error('[Health Check Storage Error]', err.message);
    status.storage = isProd ? 'DISCONNECTED' : `ERROR: ${err.message}`;
  }

  const allHealthy = status.database === 'CONNECTED' && status.redis === 'CONNECTED' && status.storage === 'CONNECTED';
  return res.status(allHealthy ? 200 : 503).json({
    status: allHealthy ? 'healthy' : 'degraded',
    services: status
  });
});

// Global Error Handler to prevent HTTP 500 HTML/stack leaks
/** Turn unhandled request errors into consistent JSON responses. */
export function globalErrorHandler(err, req, res, _next) {
  // Translate upload middleware errors before handling generic server errors.
  if (err?.name === 'MulterError') {
    if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ error: 'Maksimal 50 berkas audio per sesi' });
    }
    return res.status(400).json({ error: err.message || 'Gagal memproses unggahan berkas' });
  }

  const status = err?.statusCode || (typeof err?.status === 'number' ? err.status : 500);
  const isProd = process.env.NODE_ENV === 'production';
  if (status >= 500) {
    console.error('[Global Error Handler]', err);
  }
  const message =
    isProd && status >= 500
      ? 'Terjadi kesalahan pada server'
      : (err?.message || 'Terjadi kesalahan pada server');
  return res.status(status).json({ error: message });
}

app.use(globalErrorHandler);

export { app };
export default app;
