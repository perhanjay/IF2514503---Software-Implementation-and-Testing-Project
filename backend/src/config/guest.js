import crypto from 'crypto';

export const GUEST_LEGACY_EMAIL = 'guest@polaris.audio';
export const GUEST_EMAIL_DOMAIN = '@guest.polaris.audio';

/**
 * Returns true if an email address belongs to Polaris Audio's reserved guest namespace.
 */
export function isGuestEmail(email) {
  if (typeof email !== 'string') return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  return normalized === GUEST_LEGACY_EMAIL || normalized.endsWith(GUEST_EMAIL_DOMAIN);
}

/**
 * Generates a unique isolated email identifier for a visitor's guest session.
 */
export function createGuestEmail() {
  return `guest-${crypto.randomUUID()}${GUEST_EMAIL_DOMAIN}`;
}
