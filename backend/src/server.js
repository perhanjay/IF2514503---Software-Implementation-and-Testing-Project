import http from 'http';
import jwt from 'jsonwebtoken';
import { Server as SocketIOServer } from 'socket.io';
import app from './app.js';
import prisma from './config/prisma.js';
import { ensureBucketExists } from './config/s3.js';
import { getJwtSecret } from './config/jwt.js';
import { isGuestEmail } from './config/guest.js';
import { createCorsOptions } from './config/cors.js';
import TokenRevocationService from './services/tokenRevocationService.js';
import { SessionService } from './services/sessionService.js';
import { setSocketServer, emitToUser } from './utils/socketEmitter.js';

/** Build the error payload returned when Socket.IO rejects a handshake. */
function createSocketAuthError(message) {
  return new Error(message);
}

/**
 * Authenticates Socket.IO handshakes via JWT, user suspension status, and token revocation.
 */
export async function authenticateSocket(socket, next) {
  try {
    const handshakeToken =
      typeof socket?.handshake?.auth?.token === 'string' && socket.handshake.auth.token.trim()
        ? socket.handshake.auth.token.trim()
        : null;

    const authHeader = socket?.handshake?.headers?.authorization;
    const headerToken =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : null;

    // | headerToken;|Prefer the Socket.IO auth payload and accept a bearer header for older clients.
    const token = handshakeToken || headerToken;
    if (!token) {
      return next(createSocketAuthError('Unauthorized: Token tidak disertakan'));
    }

    const decoded = jwt.verify(token, getJwtSecret());
    const userId = decoded.userId || decoded.id;
    const user = await prisma.user.findUnique({
      where: { id: userId }
    });

    if (!user) {
      return next(createSocketAuthError('Unauthorized: Pengguna tidak ditemukan'));
    }

    if (user.status === 'SUSPENDED') {
      return next(createSocketAuthError('Akses ditolak: Akun Anda telah ditangguhkan oleh administrator'));
    }

    const isRevoked = await TokenRevocationService.isTokenRevoked(
      user.id,
      decoded.iat,
      decoded.authTime
    );
    if (isRevoked) {
      return next(createSocketAuthError('Sesi telah kedaluwarsa atau kata sandi telah diperbarui'));
    }

    socket.user = {
      ...user,
      isGuest: Boolean(decoded.isGuest || isGuestEmail(user.email))
    };
    return next();
  } catch (err) {
    if (err?.code === 'JWT_SECRET_MISCONFIGURED') {
      return next(createSocketAuthError('Authentication service is not configured'));
    }
    return next(createSocketAuthError('Unauthorized: Token tidak valid'));
  }
}

const server = http.createServer(app);
export const io = new SocketIOServer(server, {
  cors: createCorsOptions()
});
setSocketServer(io);

io.use(authenticateSocket);

io.on('connection', (socket) => {
  // Join an authenticated socket to its private user room.
  const userId = socket?.user?.id;
  if (userId) {
    socket.join(`user:${userId}`);
  }
  console.log(`[Socket.io] Client connected: ${socket.id}`);
  socket.on('disconnect', () => {
    console.log(`[Socket.io] Client disconnected: ${socket.id}`);
  });
});

export { emitToUser };

const PORT = process.env.PORT || 5000;

const isTest =
  process.env.NODE_ENV !== 'production' &&
  (process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => /(?:^|[\\/]).*\.test\.m?js$/.test(arg) || arg === '--test'));

if (!isTest) {
  // Refuse to expose authentication routes with the known development key.
  getJwtSecret();
  server.listen(PORT, async () => {
    console.log(`[Polaris Audio Backend] Server running on http://localhost:${PORT}`);
    /** Find and settle interrupted Studio jobs during startup and scheduled checks. */
    const recoverStudioJobs = () => SessionService.recoverInterruptedStudioJobs().catch((err) => {
      console.warn('[Studio Job Recovery]', err.message);
    });
    recoverStudioJobs();
    const recoveryTimer = setInterval(recoverStudioJobs, 5_000);
    recoveryTimer.unref?.();

    try {
      await ensureBucketExists();
    } catch (err) {
      console.warn(`[Storage Initialization]`, err.message);
    }
    SessionService.cleanupAbandonedUploads({ maxAgeHours: 24 }).catch((err) => {
      console.warn('[Abandoned Upload Cleanup]', err.message);
    });
    const cleanupTimer = setInterval(() => {
      SessionService.cleanupAbandonedUploads({ maxAgeHours: 24 }).catch((err) => {
        console.warn('[Abandoned Upload Cleanup]', err.message);
      });
    }, 6 * 60 * 60 * 1000);
    cleanupTimer.unref?.();

  });
}

export { server, app };
