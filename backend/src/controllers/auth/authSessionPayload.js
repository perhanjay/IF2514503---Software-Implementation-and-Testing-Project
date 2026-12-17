import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../../config/jwt.js';

/** Sign a session token with the user's identifier, role, login time, and optional claims. */
export function signAuthToken(user, expiresIn = process.env.JWT_EXPIRES_IN || '7d', extraClaims = {}) {
  return jwt.sign(
    { userId: user.id, role: user.role, authTime: Date.now(), ...extraClaims },
    getJwtSecret(),
    { expiresIn }
  );
}

/** Build a public user response that exposes password availability without the hash. */
export function serializeAuthUser(user, extras = {}) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    hasPassword: Boolean(user.passwordHash),
    emailVerified: Boolean(user.emailVerifiedAt),
    ...extras
  };
}
