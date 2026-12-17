export const EMAIL_REGEX = /^[\w.-]+@([\w-]+\.)+[a-zA-Z0-9-]{2,}$/;

/** Check the shared length and letter-and-digit rules for local passwords. */
export function isValidPasswordFormat(password) {
  return (
    typeof password === 'string' &&
    password.length >= 8 &&
    password.length <= 128 &&
    /(?=.*[a-zA-Z])(?=.*[0-9])/.test(password)
  );
}
