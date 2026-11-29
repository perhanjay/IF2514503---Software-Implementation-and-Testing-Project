export function isGuestUser(user) {
  if (!user) return true;
  if (user.isGuest === true) return true;
  const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
  return email === 'guest@polaris.audio' || email.endsWith('@guest.polaris.audio');
}
